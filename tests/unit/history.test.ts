import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AdbDeviceSummary,
  AdbTransport,
  ShellExecResult,
} from "../../src/core/adb/transport.js";
import {
  generateHistoryId,
  HistoryStore,
  undoHistory,
  validateHistoryId,
  type HistoryRecord,
} from "../../src/core/history/history.js";
import { PalmoError } from "../../src/core/types.js";

const tempDirs: string[] = [];

function createTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-history-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeMockTransport(options: {
  devices?: readonly AdbDeviceSummary[];
  onShell?: (serial: string, command: string) => Promise<ShellExecResult> | ShellExecResult;
} = {}): {
  readonly transport: AdbTransport;
  readonly commands: string[];
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
} {
  const commands: string[] = [];
  const devices = options.devices ?? [{ serial: "DEV-1", state: "device" as const }];
  const enqueueSpy = vi.fn(async <T>(_serial: string, task: () => Promise<T>): Promise<T> => task());

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => devices),
    shell: vi.fn(async (serial: string, command: string | readonly string[]) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      commands.push(cmd);
      if (options.onShell !== undefined) {
        return options.onShell(serial, cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    }),
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: enqueueSpy,
  };

  return { transport, commands, enqueueSpy };
}

describe("HistoryStore", () => {
  it("saves, loads, lists (newest first), and marks records as undone in os.tmpdir()", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const first: HistoryRecord = {
      id: "op_20261218_001",
      createdAt: "2026-12-18T10:00:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        {
          type: "package_disable",
          pkg: "com.example.bloat",
          previousState: "enabled",
        },
      ],
    };
    const second: HistoryRecord = {
      id: "op_20261218_002",
      createdAt: "2026-12-18T12:00:00.000Z",
      serial: "DEV-1",
      source: "profile:tablet",
      entries: [],
    };

    expect(await store.list()).toEqual([]);

    await store.save(first);
    await store.save(second);

    const loaded = await store.load(first.id);
    expect(loaded).toEqual(first);

    const listed = await store.list();
    expect(listed.map((r) => r.id)).toEqual(["op_20261218_002", "op_20261218_001"]);

    const marked = await store.markUndone(first.id, "2026-12-18T13:00:00.000Z");
    expect(marked.undoneAt).toBe("2026-12-18T13:00:00.000Z");
    expect((await store.load(first.id)).undoneAt).toBe("2026-12-18T13:00:00.000Z");
  });

  it("rejects duplicate ids on save with HISTORY_ALREADY_EXISTS", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const record: HistoryRecord = {
      id: generateHistoryId("dup"),
      createdAt: "2026-12-18T10:00:00.000Z",
      serial: "DEV-1",
      source: "test",
      entries: [],
    };

    await store.save(record);
    await expect(store.save(record)).rejects.toMatchObject({
      code: "HISTORY_ALREADY_EXISTS",
      retryable: false,
    });
  });

  it("reports HISTORY_IO_ERROR when the history directory cannot be created", async () => {
    const dir = createTempDataDir();
    writeFileSync(path.join(dir, "history"), "not a directory", "utf8");
    const store = new HistoryStore({ dataDir: dir });

    await expect(
      store.save({
        id: "blocked_dir",
        createdAt: new Date().toISOString(),
        serial: "DEV-1",
        source: "test",
        entries: [],
      }),
    ).rejects.toMatchObject({ code: "HISTORY_IO_ERROR", retryable: false });
  });

  it("blocks path traversal and malformed history ids", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const badIds = [
      "",
      ".",
      "..",
      "../secret",
      "..\\secret",
      "nested/id",
      "nested\\id",
      "id.json",
      "bad id",
      "id;rm",
    ];

    for (const badId of badIds) {
      expect(() => validateHistoryId(badId)).toThrowError(PalmoError);
      await expect(store.load(badId)).rejects.toMatchObject({
        code: "INVALID_HISTORY_ID",
        retryable: false,
      });
    }
  });

  it("rejects inconsistent setting_put and corrupted history files", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    await expect(
      store.save({
        id: "bad_setting_1",
        createdAt: "2026-12-18T10:00:00.000Z",
        serial: "DEV-1",
        source: "test",
        entries: [
          {
            type: "setting_put",
            namespace: "global",
            key: "stay_on_while_plugged_in",
            existed: true,
            previousValue: null as unknown as string,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "INVALID_HISTORY_RECORD" });

    await expect(
      store.save({
        id: "bad_setting_2",
        createdAt: "2026-12-18T10:00:00.000Z",
        serial: "DEV-1",
        source: "test",
        entries: [
          {
            type: "setting_put",
            namespace: "global",
            key: "stay_on_while_plugged_in",
            existed: false,
            previousValue: "7" as unknown as null,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "INVALID_HISTORY_RECORD" });

    await store.save({
      id: "valid_seed",
      createdAt: "2026-12-18T10:00:00.000Z",
      serial: "DEV-1",
      source: "test",
      entries: [],
    });
    writeFileSync(
      path.join(store.historyDir, "mismatched.json"),
      JSON.stringify({
        id: "other_id",
        createdAt: "2026-12-18T10:00:00.000Z",
        serial: "DEV-1",
        source: "test",
        entries: [],
      }),
      "utf8",
    );

    await expect(store.load("mismatched")).rejects.toMatchObject({
      code: "INVALID_HISTORY_RECORD",
    });
  });

  it("updates an existing record atomically and removes records cleanly", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const record: HistoryRecord = {
      id: "op_update_remove",
      createdAt: "2026-12-18T10:00:00.000Z",
      serial: "DEV-1",
      source: "profile:demo",
      entries: [
        { type: "setting_put", namespace: "global", key: "a", existed: false, previousValue: null },
        { type: "setting_put", namespace: "global", key: "b", existed: false, previousValue: null },
      ],
    };

    await store.save(record);
    const updated = await store.update({
      ...record,
      entries: [record.entries[0]!],
    });
    expect(updated.entries).toHaveLength(1);
    expect((await store.load(record.id)).entries).toHaveLength(1);

    await store.remove(record.id);
    await expect(store.load(record.id)).rejects.toMatchObject({ code: "HISTORY_NOT_FOUND" });
    await expect(store.remove(record.id)).rejects.toMatchObject({ code: "HISTORY_NOT_FOUND" });
    await expect(store.update(record)).rejects.toMatchObject({ code: "HISTORY_NOT_FOUND" });
  });
});

describe("undoHistory", () => {
  it("reverts all entry types in LIFO order inside transport.enqueue, distinguishes unset vs literal 'null', and never runs appops reset", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const record: HistoryRecord = {
      id: "undo_all_types",
      createdAt: "2026-12-18T11:00:00.000Z",
      serial: "DEV-1",
      source: "profile:tablet",
      entries: [
        {
          type: "package_disable",
          pkg: "com.example.enabled_app",
          previousState: "enabled",
        },
        {
          type: "package_disable",
          pkg: "com.example.already_disabled",
          previousState: "disabled",
        },
        {
          type: "package_uninstall_system",
          pkg: "com.example.sysbloat",
          systemCodePath: "/product/app/SysBloat/SysBloat.apk",
        },
        {
          type: "setting_put",
          namespace: "global",
          key: "fresh_setting",
          existed: false,
          previousValue: null,
        },
        {
          type: "setting_put",
          namespace: "secure",
          key: "literal_null_setting",
          existed: true,
          previousValue: "null",
        },
        {
          type: "setting_put",
          namespace: "system",
          key: "custom_label",
          existed: true,
          previousValue: "it's $(unsafe); rm -rf /",
        },
        {
          type: "appop_set",
          pkg: "com.example.bgapp",
          op: "RUN_IN_BACKGROUND",
          previousMode: "allow",
        },
        {
          type: "standby_bucket",
          pkg: "com.example.bgapp",
          previousBucket: "working_set",
        },
      ],
    };

    await store.save(record);
    const { transport, commands, enqueueSpy } = makeMockTransport();

    const result = await undoHistory(transport, store, record.id);

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy).toHaveBeenCalledWith("DEV-1", expect.any(Function));
    expect(result.revertedCount).toBe(7);
    expect(result.skippedCount).toBe(1);
    expect(result.steps).toHaveLength(8);

    // Exact LIFO order and POSIX single-quote escaping
    expect(commands).toEqual([
      "'am' 'set-standby-bucket' 'com.example.bgapp' 'working_set'",
      "'cmd' 'appops' 'set' 'com.example.bgapp' 'RUN_IN_BACKGROUND' 'allow'",
      "'settings' 'put' 'system' 'custom_label' 'it'\\''s $(unsafe); rm -rf /'",
      "'settings' 'put' 'secure' 'literal_null_setting' 'null'",
      "'settings' 'delete' 'global' 'fresh_setting'",
      "'cmd' 'package' 'install-existing' '--user' '0' 'com.example.sysbloat'",
      "'pm' 'enable' '--user' '0' 'com.example.enabled_app'",
    ]);

    // Must never issue broad appops reset
    for (const cmd of commands) {
      expect(cmd).not.toContain("reset");
    }

    // Marked as undone after all steps succeed
    const persisted = await store.load(record.id);
    expect(persisted.undoneAt).toBe(result.undoneAt);

    // Re-running undo rejects with HISTORY_ALREADY_UNDONE
    await expect(undoHistory(transport, store, record.id)).rejects.toMatchObject({
      code: "HISTORY_ALREADY_UNDONE",
      retryable: false,
    });
  });

  it.each([true, false])("handles empty Doze undo output with previousWhitelisted=%s", async (previousWhitelisted) => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport, commands } = makeMockTransport();
    await store.save({
      id: "doze", serial: "DEV-1", source: "profile",
      createdAt: "2026-12-18T11:00:00.000Z",
      entries: [{ type: "battery_whitelist", pkg: "com.example.app", previousWhitelisted }],
    });
    const undo = undoHistory(transport, store, "doze");
    if (previousWhitelisted) {
      await expect(undo).rejects.toMatchObject({
        code: "UNDO_STEP_FAILED",
        message: expect.stringContaining("did not confirm adding"),
      });
    } else {
      await expect(undo).resolves.toMatchObject({ revertedCount: 1 });
    }
    expect(commands).toEqual([
      `'dumpsys' 'deviceidle' 'whitelist' '${previousWhitelisted ? "+" : "-"}com.example.app'`,
    ]);
  });

  it("rejects DEVICE_MISMATCH when explicit or connected serial diverges from record.serial", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    await store.save({
      id: "serial_check",
      createdAt: "2026-12-18T11:00:00.000Z",
      serial: "DEV-ORIG",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.app", previousState: "enabled" },
      ],
    });

    const { transport, commands } = makeMockTransport({
      devices: [{ serial: "DEV-OTHER", state: "device" }],
    });

    await expect(undoHistory(transport, store, "serial_check")).rejects.toMatchObject({
      code: "DEVICE_MISMATCH",
      retryable: false,
    });

    await expect(
      undoHistory(transport, store, "serial_check", "DEV-OTHER"),
    ).rejects.toMatchObject({
      code: "DEVICE_MISMATCH",
      retryable: false,
    });

    expect(commands).toEqual([]);
    expect((await store.load("serial_check")).undoneAt).toBeUndefined();
  });

  it("respects PALMO_DEVICE in undoHistory without ever reverting another device's record", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    await store.save({
      id: "env_serial_check",
      createdAt: "2026-12-18T11:00:00.000Z",
      serial: "DEV-ORIG",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.app", previousState: "enabled" },
      ],
    });

    const multi = makeMockTransport({
      devices: [
        { serial: "DEV-ORIG", state: "device", model: "Pixel_9" },
        { serial: "DEV-OTHER", state: "device", model: "SM-A556E" },
      ],
    });

    // Mismatched PALMO_DEVICE must reject with DEVICE_MISMATCH and execute zero commands
    await expect(
      undoHistory(multi.transport, store, "env_serial_check", undefined, {
        PALMO_DEVICE: "DEV-OTHER",
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_MISMATCH",
      retryable: false,
    });
    expect(multi.commands).toEqual([]);

    // Even when only DEV-ORIG is connected, a mismatched PALMO_DEVICE must fail closed
    const single = makeMockTransport({
      devices: [{ serial: "DEV-ORIG", state: "device" }],
    });
    await expect(
      undoHistory(single.transport, store, "env_serial_check", undefined, {
        PALMO_DEVICE: "DEV-OTHER",
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_MISMATCH",
      retryable: false,
    });
    expect(single.commands).toEqual([]);

    // Blank PALMO_DEVICE falls back to normal ambiguity check when multiple devices are connected
    await expect(
      undoHistory(multi.transport, store, "env_serial_check", undefined, {
        PALMO_DEVICE: "   ",
      }),
    ).rejects.toMatchObject({
      code: "AMBIGUOUS_DEVICE",
      retryable: false,
    });
    expect(multi.commands).toEqual([]);

    // Matching PALMO_DEVICE succeeds cleanly across multiple devices
    const undoneViaEnv = await undoHistory(
      multi.transport,
      store,
      "env_serial_check",
      undefined,
      { PALMO_DEVICE: "  DEV-ORIG  " },
    );
    expect(undoneViaEnv.serial).toBe("DEV-ORIG");
    expect(undoneViaEnv.revertedCount).toBe(1);
    expect(multi.commands).toEqual([
      "'pm' 'enable' '--user' '0' 'com.example.app'",
    ]);

    // Explicit requestedSerial overrides mismatched PALMO_DEVICE
    await store.save({
      id: "env_override_check",
      createdAt: "2026-12-18T11:05:00.000Z",
      serial: "DEV-ORIG",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.app2", previousState: "enabled" },
      ],
    });
    const undoneViaExplicit = await undoHistory(
      multi.transport,
      store,
      "env_override_check",
      "DEV-ORIG",
      { PALMO_DEVICE: "DEV-OTHER" },
    );
    expect(undoneViaExplicit.serial).toBe("DEV-ORIG");
    expect(undoneViaExplicit.revertedCount).toBe(1);
  });

  it("propagates errors and does NOT mark undoneAt if any undo step fails", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    await store.save({
      id: "partial_failure",
      createdAt: "2026-12-18T11:00:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.first", previousState: "enabled" },
        {
          type: "package_uninstall_system",
          pkg: "com.example.second",
          systemCodePath: "/system/app/Second/Second.apk",
        },
      ],
    });

    const { transport, commands } = makeMockTransport({
      onShell: (_serial, cmd) => {
        if (cmd.includes("install-existing")) {
          return {
            stdout: "android.content.pm.PackageManager$NameNotFoundException: missing",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    await expect(undoHistory(transport, store, "partial_failure")).rejects.toMatchObject({
      code: "UNDO_STEP_FAILED",
      retryable: false,
    });

    // Stopped immediately on first LIFO failure
    expect(commands).toHaveLength(1);
    expect((await store.load("partial_failure")).undoneAt).toBeUndefined();
  });

  it("fails closed when exitCode is null and stderr reports Permission denied or package command lacks confirmation", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    await store.save({
      id: "null_exit_stderr",
      createdAt: "2026-12-18T11:00:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        { type: "setting_put", namespace: "global", key: "k", existed: false, previousValue: null },
      ],
    });

    const stderrTransport = makeMockTransport({
      onShell: () => ({
        stdout: "",
        stderr: "Permission denied",
        exitCode: null,
        truncated: false,
      }),
    });

    await expect(
      undoHistory(stderrTransport.transport, store, "null_exit_stderr"),
    ).rejects.toMatchObject({
      code: "UNDO_STEP_FAILED",
      retryable: false,
    });
    expect((await store.load("null_exit_stderr")).undoneAt).toBeUndefined();

    await store.save({
      id: "null_exit_unconfirmed_pm",
      createdAt: "2026-12-18T11:01:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.app", previousState: "enabled" },
      ],
    });

    const unconfirmedPmTransport = makeMockTransport({
      onShell: () => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        truncated: false,
      }),
    });

    await expect(
      undoHistory(unconfirmedPmTransport.transport, store, "null_exit_unconfirmed_pm"),
    ).rejects.toMatchObject({
      code: "UNDO_STEP_FAILED",
      retryable: false,
    });
    expect((await store.load("null_exit_unconfirmed_pm")).undoneAt).toBeUndefined();

    const confirmedPmTransport = makeMockTransport({
      onShell: () => ({
        stdout: "Package com.example.app new state: enabled\n",
        stderr: "",
        exitCode: null,
        truncated: false,
      }),
    });

    const ok = await undoHistory(confirmedPmTransport.transport, store, "null_exit_unconfirmed_pm");
    expect(ok.revertedCount).toBe(1);
    expect((await store.load("null_exit_unconfirmed_pm")).undoneAt).toBe(ok.undoneAt);

    await store.save({
      id: "null_exit_not_installed",
      createdAt: "2026-12-18T11:02:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        {
          type: "package_uninstall_system",
          pkg: "com.example.sys",
          systemCodePath: "/system/app/Sys/Sys.apk",
        },
      ],
    });

    for (const badStdout of [
      "Package com.example.sys not installed for user 0\n",
      "Package com.example.other installed for user: 0\n",
      "Package com.example.sys installed for user: 10\n",
      "",
    ]) {
      const badReinstallTransport = makeMockTransport({
        onShell: () => ({
          stdout: badStdout,
          stderr: "",
          exitCode: null,
          truncated: false,
        }),
      });
      await expect(
        undoHistory(badReinstallTransport.transport, store, "null_exit_not_installed"),
      ).rejects.toMatchObject({
        code: "UNDO_STEP_FAILED",
        retryable: false,
      });
      expect((await store.load("null_exit_not_installed")).undoneAt).toBeUndefined();
    }

    const okReinstallTransport = makeMockTransport({
      onShell: () => ({
        stdout: "Package com.example.sys installed for user: 0\n",
        stderr: "",
        exitCode: null,
        truncated: false,
      }),
    });
    const okReinstall = await undoHistory(
      okReinstallTransport.transport,
      store,
      "null_exit_not_installed",
    );
    expect(okReinstall.revertedCount).toBe(1);
    expect((await store.load("null_exit_not_installed")).undoneAt).toBe(okReinstall.undoneAt);
  });

  it("revalidates record.serial after reloading inside transport.enqueue and blocks serial tampering with DEVICE_MISMATCH", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const recordPath = path.join(store.historyDir, "tampered_serial.json");
    await store.save({
      id: "tampered_serial",
      createdAt: "2026-12-18T11:00:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.app", previousState: "enabled" },
      ],
    });

    const commands: string[] = [];
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "DEV-1", state: "device" as const }]),
      shell: vi.fn(async (_serial, command) => {
        commands.push(Array.isArray(command) ? command.join(" ") : command);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => {
        // Simulate history file serial changing between initial load and queued execution
        writeFileSync(
          recordPath,
          JSON.stringify(
            {
              id: "tampered_serial",
              createdAt: "2026-12-18T11:00:00.000Z",
              serial: "DEV-2",
              source: "debloat",
              entries: [
                { type: "package_disable", pkg: "com.example.app", previousState: "enabled" },
              ],
            },
            null,
            2,
          ),
          "utf8",
        );
        return task();
      }),
    };

    await expect(undoHistory(transport, store, "tampered_serial")).rejects.toMatchObject({
      code: "DEVICE_MISMATCH",
      retryable: false,
    });
    expect(commands).toEqual([]);
  });

  it("validates storage_trash and storage_move history schemas strictly", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });

    const invalidRecords: readonly HistoryRecord[] = [
      {
        id: "bad_storage_outside",
        createdAt: "2026-12-19T10:00:00.000Z",
        serial: "DEV-1",
        source: "storage:trash",
        entries: [
          {
            type: "storage_trash",
            originalPath: "/system/app/Foo.apk",
            trashPath: "/sdcard/.palmo-trash/bad_storage_outside/0_Foo.apk",
          },
        ],
      },
      {
        id: "bad_storage_batch_mismatch",
        createdAt: "2026-12-19T10:00:00.000Z",
        serial: "DEV-1",
        source: "storage:trash",
        entries: [
          {
            type: "storage_trash",
            originalPath: "/sdcard/Download/a.apk",
            trashPath: "/sdcard/.palmo-trash/other_batch/0_a.apk",
          },
        ],
      },
      {
        id: "bad_storage_move_nested",
        createdAt: "2026-12-19T10:00:00.000Z",
        serial: "DEV-1",
        source: "storage:move",
        entries: [
          {
            type: "storage_move",
            fromPath: "/sdcard/Folder",
            toPath: "/sdcard/Folder/Nested",
          },
        ],
      },
    ];

    for (const record of invalidRecords) {
      await expect(store.save(record)).rejects.toMatchObject({
        code: "INVALID_HISTORY_RECORD",
        retryable: false,
      });
    }
  });

  it("undoes storage_trash and storage_move in LIFO order, recreates missing parent dir, refuses overwrites, and uses rmdir (never rm -rf)", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const record: HistoryRecord = {
      id: "undo_storage_mix",
      createdAt: "2026-12-19T11:00:00.000Z",
      serial: "DEV-1",
      source: "storage:trash",
      entries: [
        {
          type: "storage_trash",
          originalPath: "/sdcard/Download/Sub/first.apk",
          trashPath: "/sdcard/.palmo-trash/undo_storage_mix/0_first.apk",
        },
        {
          type: "storage_move",
          fromPath: "/sdcard/Download/moved.pdf",
          toPath: "/sdcard/Documents/moved.pdf",
        },
      ],
    };
    await store.save(record);

    // 1. Refuses overwrite when destination already exists
    const overwriteTransport = makeMockTransport({
      onShell: (_serial, cmd) => {
        if (cmd.includes("'/sdcard/Documents/moved.pdf'") && cmd.startsWith("if ")) {
          return { stdout: "file\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'/sdcard/Download/moved.pdf'") && cmd.startsWith("if ")) {
          return { stdout: "file\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });
    await expect(
      undoHistory(overwriteTransport.transport, store, record.id),
    ).rejects.toMatchObject({
      code: "UNDO_STEP_FAILED",
      retryable: false,
    });
    expect(overwriteTransport.commands.some((c) => c.startsWith("'mv'"))).toBe(false);
    expect((await store.load(record.id)).undoneAt).toBeUndefined();

    // 2. Clean LIFO restore recreates missing /sdcard/Download/Sub and cleans trash dir via rmdir
    const existingPaths = new Set<string>([
      "/sdcard",
      "/sdcard/Download",
      "/sdcard/Documents",
      "/sdcard/Documents/moved.pdf",
      "/sdcard/.palmo-trash",
      "/sdcard/.palmo-trash/undo_storage_mix",
      "/sdcard/.palmo-trash/undo_storage_mix/0_first.apk",
    ]);
    const dirPaths = new Set<string>([
      "/sdcard",
      "/sdcard/Download",
      "/sdcard/Documents",
      "/sdcard/.palmo-trash",
      "/sdcard/.palmo-trash/undo_storage_mix",
    ]);

    const okTransport = makeMockTransport({
      onShell: (_serial, cmd) => {
        if (cmd.includes("mv -n -T ")) {
          const mvMatch = /mv -n -T '([^']+)' '([^']+)'/.exec(cmd);
          const src = mvMatch?.[1] ?? "";
          const dst = mvMatch?.[2] ?? "";
          if (!existingPaths.has(src)) {
            return { stdout: "PALMO_ERR_MISSING_SRC\n", stderr: "", exitCode: 3, truncated: false };
          }
          if (existingPaths.has(dst)) {
            return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
          }
          existingPaths.delete(src);
          existingPaths.add(dst);
          return { stdout: "PALMO_MOVED\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.startsWith("if ")) {
          const m = /\[ -d '([^']+)' \]/.exec(cmd);
          const p = m?.[1] ?? "";
          if (!existingPaths.has(p)) {
            return { stdout: "missing\n", stderr: "", exitCode: 0, truncated: false };
          }
          return {
            stdout: dirPaths.has(p) ? "dir\n" : "file\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'mkdir' '-p' ")) {
          const p = cmd.slice("'mkdir' '-p' '".length, -1);
          existingPaths.add(p);
          dirPaths.add(p);
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.startsWith("'rmdir' ")) {
          const p = cmd.slice("'rmdir' '".length, -1);
          existingPaths.delete(p);
          dirPaths.delete(p);
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    const undone = await undoHistory(okTransport.transport, store, record.id);
    expect(undone.revertedCount).toBe(2);
    expect(undone.steps.map((s) => s.entry.type)).toEqual(["storage_move", "storage_trash"]);
    expect(okTransport.commands).toContain("'mkdir' '-p' '/sdcard/Download/Sub'");
    expect(
      okTransport.commands.some((c) =>
        c.includes("mv -n -T '/sdcard/Documents/moved.pdf' '/sdcard/Download/moved.pdf'"),
      ),
    ).toBe(true);
    expect(
      okTransport.commands.some((c) =>
        c.includes(
          "mv -n -T '/sdcard/.palmo-trash/undo_storage_mix/0_first.apk' '/sdcard/Download/Sub/first.apk'",
        ),
      ),
    ).toBe(true);
    expect(okTransport.commands).toContain("'rmdir' '/sdcard/.palmo-trash/undo_storage_mix'");
    expect(okTransport.commands.some((c) => /\brm\b/.test(c))).toBe(false);
    expect((await store.load(record.id)).undoneAt).toBe(undone.undoneAt);
  });

  it("persists incremental undo progress for retry after partial failure and reconciles uncertain no-op entries without overwriting", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });

    // 1. Multi-entry storage_trash where B (index 1) restores, A (index 0) fails on collision,
    // then user resolves A's collision and retries undo -> skips already-restored B and restores A!
    const partialRecord: HistoryRecord = {
      id: "undo_resume_batch",
      createdAt: "2026-12-19T12:00:00.000Z",
      serial: "DEV-1",
      source: "storage:trash",
      entries: [
        {
          type: "storage_trash",
          originalPath: "/sdcard/Download/a.apk",
          trashPath: "/sdcard/.palmo-trash/undo_resume_batch/0_a.apk",
        },
        {
          type: "storage_trash",
          originalPath: "/sdcard/Download/b.apk",
          trashPath: "/sdcard/.palmo-trash/undo_resume_batch/1_b.apk",
        },
      ],
    };
    await store.save(partialRecord);

    const files = new Set<string>([
      "/sdcard",
      "/sdcard/Download",
      "/sdcard/Download/a.apk", // Temporary colliding file blocking A
      "/sdcard/.palmo-trash",
      "/sdcard/.palmo-trash/undo_resume_batch",
      "/sdcard/.palmo-trash/undo_resume_batch/0_a.apk",
      "/sdcard/.palmo-trash/undo_resume_batch/1_b.apk",
    ]);
    const dirs = new Set<string>([
      "/sdcard",
      "/sdcard/Download",
      "/sdcard/.palmo-trash",
      "/sdcard/.palmo-trash/undo_resume_batch",
    ]);

    const makeFsTransport = () =>
      makeMockTransport({
        onShell: (_serial, cmd) => {
          if (cmd.includes("mv -n -T ")) {
            const mvMatch = /mv -n -T '([^']+)' '([^']+)'/.exec(cmd);
            const src = mvMatch?.[1] ?? "";
            const dst = mvMatch?.[2] ?? "";
            if (!files.has(src)) {
              return { stdout: "PALMO_ERR_MISSING_SRC\n", stderr: "", exitCode: 3, truncated: false };
            }
            if (files.has(dst)) {
              return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
            }
            files.delete(src);
            files.add(dst);
            return { stdout: "PALMO_MOVED\n", stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.startsWith("if ")) {
            const m = /\[ -d '([^']+)' \]/.exec(cmd);
            const p = m?.[1] ?? "";
            if (!files.has(p)) {
              return { stdout: "missing\n", stderr: "", exitCode: 0, truncated: false };
            }
            return {
              stdout: dirs.has(p) ? "dir\n" : "file\n",
              stderr: "",
              exitCode: 0,
              truncated: false,
            };
          }
          if (cmd.startsWith("'rmdir' ")) {
            const p = cmd.slice("'rmdir' '".length, -1);
            files.delete(p);
            dirs.delete(p);
            return { stdout: "", stderr: "", exitCode: 0, truncated: false };
          }
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        },
      });

    // Attempt 1: B restores cleanly, A fails on collision; progress [1] persisted on disk
    await expect(
      undoHistory(makeFsTransport().transport, store, partialRecord.id),
    ).rejects.toMatchObject({ code: "UNDO_STEP_FAILED" });
    expect(files.has("/sdcard/Download/b.apk")).toBe(true);
    expect(files.has("/sdcard/.palmo-trash/undo_resume_batch/1_b.apk")).toBe(false);
    const midState = await store.load(partialRecord.id);
    expect(midState.undoneAt).toBeUndefined();
    expect(midState.revertedEntryIndices).toEqual([1]);

    // User removes colliding file at A's original path and retries undo
    files.delete("/sdcard/Download/a.apk");
    const retryTransport = makeFsTransport();
    const retryRes = await undoHistory(retryTransport.transport, store, partialRecord.id);
    expect(retryRes.revertedCount).toBe(1);
    expect(retryRes.skippedCount).toBe(1);
    expect(files.has("/sdcard/Download/a.apk")).toBe(true);
    expect(files.has("/sdcard/.palmo-trash/undo_resume_batch")).toBe(false);
    const finalState = await store.load(partialRecord.id);
    expect(finalState.undoneAt).toBe(retryRes.undoneAt);
    expect(finalState.revertedEntryIndices).toBeUndefined();

    // 2. Uncertain in-flight entry whose move never took effect does NOT block restoring earlier items
    const uncertainRecord: HistoryRecord = {
      id: "undo_uncertain_batch",
      createdAt: "2026-12-19T12:05:00.000Z",
      serial: "DEV-1",
      source: "storage:trash",
      entries: [
        {
          type: "storage_trash",
          originalPath: "/sdcard/Download/confirmed.apk",
          trashPath: "/sdcard/.palmo-trash/undo_uncertain_batch/0_confirmed.apk",
        },
        {
          type: "storage_trash",
          originalPath: "/sdcard/Download/never_moved.apk",
          trashPath: "/sdcard/.palmo-trash/undo_uncertain_batch/1_never_moved.apk",
          uncertain: true,
        },
      ],
    };
    await store.save(uncertainRecord);

    files.add("/sdcard/Download/never_moved.apk");
    files.add("/sdcard/.palmo-trash/undo_uncertain_batch");
    dirs.add("/sdcard/.palmo-trash/undo_uncertain_batch");
    files.add("/sdcard/.palmo-trash/undo_uncertain_batch/0_confirmed.apk");

    const uncertainRes = await undoHistory(makeFsTransport().transport, store, uncertainRecord.id);
    expect(uncertainRes.revertedCount).toBe(1);
    expect(uncertainRes.skippedCount).toBe(1);
    expect(files.has("/sdcard/Download/confirmed.apk")).toBe(true);
    expect(files.has("/sdcard/Download/never_moved.apk")).toBe(true);
    expect(files.has("/sdcard/.palmo-trash/undo_uncertain_batch")).toBe(false);

    // 3. Empty stdout with exitCode=null during undo mv fails closed
    const nullMoveRecord: HistoryRecord = {
      id: "undo_null_mv",
      createdAt: "2026-12-19T12:10:00.000Z",
      serial: "DEV-1",
      source: "storage:move",
      entries: [
        {
          type: "storage_move",
          fromPath: "/sdcard/Download/x.pdf",
          toPath: "/sdcard/Documents/x.pdf",
        },
      ],
    };
    await store.save(nullMoveRecord);
    const nullMoveTransport = makeMockTransport({
      onShell: (_serial, cmd) => {
        if (cmd.includes("mv -n -T ")) {
          return { stdout: "", stderr: "", exitCode: null, truncated: false };
        }
        if (cmd.startsWith("if ")) {
          if (cmd.includes("'/sdcard/Documents/x.pdf'")) {
            return { stdout: "file\n", stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.includes("'/sdcard/Download/x.pdf'")) {
            return { stdout: "missing\n", stderr: "", exitCode: 0, truncated: false };
          }
          return { stdout: "dir\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });
    await expect(
      undoHistory(nullMoveTransport.transport, store, nullMoveRecord.id),
    ).rejects.toMatchObject({ code: "UNDO_STEP_FAILED" });
    expect((await store.load(nullMoveRecord.id)).undoneAt).toBeUndefined();

    // 4. Directory-to-directory race during undo (mv -n -T detects PALMO_ERR_EXISTS_DST without nesting)
    const dirRaceRecord: HistoryRecord = {
      id: "undo_dir_race",
      createdAt: "2026-12-19T12:15:00.000Z",
      serial: "DEV-1",
      source: "storage:move",
      entries: [
        {
          type: "storage_move",
          fromPath: "/sdcard/Projects/Alpha",
          toPath: "/sdcard/Archive/Alpha",
        },
      ],
    };
    await store.save(dirRaceRecord);
    const dirRaceUndoTransport = makeMockTransport({
      onShell: (_serial, cmd) => {
        if (cmd.includes("mv -n -T ")) {
          expect(cmd).toContain("mv -n -T '/sdcard/Archive/Alpha' '/sdcard/Projects/Alpha'");
          return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
        }
        if (cmd.startsWith("if ")) {
          if (cmd.includes("'/sdcard/Archive/Alpha'")) {
            return { stdout: "dir\n", stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.includes("'/sdcard/Projects/Alpha'")) {
            return { stdout: "missing\n", stderr: "", exitCode: 0, truncated: false };
          }
          return { stdout: "dir\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });
    await expect(
      undoHistory(dirRaceUndoTransport.transport, store, dirRaceRecord.id),
    ).rejects.toMatchObject({ code: "UNDO_STEP_FAILED" });
    expect((await store.load(dirRaceRecord.id)).undoneAt).toBeUndefined();
  });

  it("reverts package_suspend entries in reverse order via pm unsuspend requiring positive confirmation and fails when state stays true", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const record: HistoryRecord = {
      id: "undo_package_suspend",
      createdAt: "2026-12-21T12:00:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        {
          type: "package_suspend",
          pkg: "com.example.first",
          previousState: "unsuspended",
        },
        {
          type: "package_suspend",
          pkg: "com.example.already_suspended",
          previousState: "suspended",
        },
        {
          type: "package_suspend",
          pkg: "com.example.second",
          previousState: "unsuspended",
        },
      ],
    };

    await store.save(record);

    // 1. Fails closed when exitCode=0 but stdout prints new suspended state: true (or lacks confirmation)
    for (const badStdout of [
      "Package com.example.second new suspended state: true\n",
      "Package com.example.other new suspended state: false\n",
      "Package com.example.second new suspended state: false\nPackage com.example.second new suspended state: true\n",
      "",
    ]) {
      const badTransport = makeMockTransport({
        onShell: () => ({
          stdout: badStdout,
          stderr: "",
          exitCode: 0,
          truncated: false,
        }),
      });
      await expect(
        undoHistory(badTransport.transport, store, record.id),
      ).rejects.toMatchObject({
        code: "UNDO_STEP_FAILED",
        retryable: false,
      });
      expect((await store.load(record.id)).undoneAt).toBeUndefined();
    }

    // 2. Succeeds in exact LIFO order when pm unsuspend confirms new suspended state: false
    const okTransport = makeMockTransport({
      onShell: (_serial, cmd) => {
        const pkgMatch = /'([^']+)'$/.exec(cmd);
        const pkg = pkgMatch?.[1] ?? "unknown";
        return {
          stdout: `Package ${pkg} new suspended state: false\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    const result = await undoHistory(okTransport.transport, store, record.id);
    expect(result.revertedCount).toBe(2);
    expect(result.skippedCount).toBe(1);
    expect(okTransport.commands).toEqual([
      "'pm' 'unsuspend' '--user' '0' 'com.example.second'",
      "'pm' 'unsuspend' '--user' '0' 'com.example.first'",
    ]);
    expect((await store.load(record.id)).undoneAt).toBe(result.undoneAt);
  });

  it("reverts RUN_ANY_IN_BACKGROUND with previousMode 'default' using 'allow' (including case/prefix variants) while preserving other appops and non-default modes", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const record: HistoryRecord = {
      id: "undo_run_any_bg_default",
      createdAt: "2026-12-22T14:00:00.000Z",
      serial: "DEV-1",
      source: "profile:legacy-history",
      entries: [
        {
          type: "appop_set",
          pkg: "com.example.app1",
          op: "RUN_ANY_IN_BACKGROUND",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app2",
          op: "run_any_in_background",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app3",
          op: "OP_RUN_ANY_IN_BACKGROUND",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app4",
          op: "op_run_any_in_background",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app5",
          op: "android:run_any_in_background",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app6",
          op: "RUN_ANY_IN_BACKGROUND",
          previousMode: "ignore",
        },
        {
          type: "appop_set",
          pkg: "com.example.app7",
          op: "RUN_ANY_IN_BACKGROUND",
          previousMode: "deny",
        },
        {
          type: "appop_set",
          pkg: "com.example.app8",
          op: "RUN_ANY_IN_BACKGROUND",
          previousMode: "foreground",
        },
        {
          type: "appop_set",
          pkg: "com.example.app9",
          op: "WAKE_LOCK",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app10",
          op: "RUN_IN_BACKGROUND",
          previousMode: "default",
        },
        {
          type: "appop_set",
          pkg: "com.example.app11",
          op: "OP_RUN_IN_BACKGROUND",
          previousMode: "default",
        },
      ],
    };

    await store.save(record);
    const { transport, commands } = makeMockTransport();

    const result = await undoHistory(transport, store, record.id);
    expect(result.revertedCount).toBe(11);
    expect(result.skippedCount).toBe(0);

    // LIFO order; all RUN_ANY_IN_BACKGROUND variants canonicalize to RUN_ANY_IN_BACKGROUND
    expect(commands).toEqual([
      "'cmd' 'appops' 'set' 'com.example.app11' 'OP_RUN_IN_BACKGROUND' 'default'",
      "'cmd' 'appops' 'set' 'com.example.app10' 'RUN_IN_BACKGROUND' 'default'",
      "'cmd' 'appops' 'set' 'com.example.app9' 'WAKE_LOCK' 'default'",
      "'cmd' 'appops' 'set' 'com.example.app8' 'RUN_ANY_IN_BACKGROUND' 'foreground'",
      "'cmd' 'appops' 'set' 'com.example.app7' 'RUN_ANY_IN_BACKGROUND' 'deny'",
      "'cmd' 'appops' 'set' 'com.example.app6' 'RUN_ANY_IN_BACKGROUND' 'ignore'",
      "'cmd' 'appops' 'set' 'com.example.app5' 'RUN_ANY_IN_BACKGROUND' 'allow'",
      "'cmd' 'appops' 'set' 'com.example.app4' 'RUN_ANY_IN_BACKGROUND' 'allow'",
      "'cmd' 'appops' 'set' 'com.example.app3' 'RUN_ANY_IN_BACKGROUND' 'allow'",
      "'cmd' 'appops' 'set' 'com.example.app2' 'RUN_ANY_IN_BACKGROUND' 'allow'",
      "'cmd' 'appops' 'set' 'com.example.app1' 'RUN_ANY_IN_BACKGROUND' 'allow'",
    ]);
  });
});
