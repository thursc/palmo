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
});
