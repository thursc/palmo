import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SerialQueue,
  type AdbDeviceSummary,
  type AdbTransport,
  type ShellExecOptions,
  type ShellExecResult,
} from "../../src/core/adb/transport.js";
import { HistoryStore, undoHistory } from "../../src/core/history/history.js";
import {
  analyzeStorage,
  listStorage,
  moveStorage,
  normalizeStoragePath,
  parseDuDirectoriesOutput,
  parseListStorageOutput,
  parseStatFilesOutput,
  STORAGE_ROOT,
  STORAGE_TRASH_ROOT,
  trashStorage,
  validateStoragePath,
} from "../../src/core/storage/storage.js";
import { PalmoError } from "../../src/core/types.js";

const tempDirs: string[] = [];

function createTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-storage-test-"));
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

type VirtualNode =
  | { readonly kind: "dir"; readonly mtime?: number }
  | { readonly kind: "file"; readonly sizeBytes: number; readonly mtime?: number }
  | { readonly kind: "symlink"; readonly target: string; readonly mtime?: number };

function unquotePosixArg(token: string): string {
  if (token.startsWith("'") && token.endsWith("'")) {
    return token.slice(1, -1).replaceAll("'\\''", "'");
  }
  return token;
}

function splitShellArgs(cmd: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let i = 0;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === undefined) {
      break;
    }
    if (inSingle) {
      if (ch === "'" && cmd.slice(i, i + 4) === "'\\''") {
        current += "'";
        i += 4;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function createVirtualStorageTransport(options: {
  initialNodes?: Readonly<Record<string, VirtualNode>>;
  devices?: readonly AdbDeviceSummary[];
  onShell?: (
    command: string,
    nodes: Map<string, VirtualNode>,
  ) => ShellExecResult | Promise<ShellExecResult> | undefined;
} = {}): {
  readonly transport: AdbTransport;
  readonly nodes: Map<string, VirtualNode>;
  readonly commands: string[];
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
} {
  const nodes = new Map<string, VirtualNode>();
  nodes.set("/sdcard", { kind: "dir", mtime: 1_700_000_000 });
  if (options.initialNodes !== undefined) {
    for (const [k, v] of Object.entries(options.initialNodes)) {
      nodes.set(k, v);
    }
  }

  const commands: string[] = [];
  const devices: readonly AdbDeviceSummary[] = options.devices ?? [
    { serial: "EMU-STORE", state: "device", model: "Pixel_9" },
  ];
  const enqueueSpy = vi.fn(async <T>(_serial: string, task: () => Promise<T>): Promise<T> =>
    task(),
  );

  const ensureDirAncestors = (dirPath: string): void => {
    const parts = dirPath.slice("/sdcard".length).split("/").filter(Boolean);
    let current = "/sdcard";
    for (const part of parts) {
      current = `${current}/${part}`;
      if (!nodes.has(current)) {
        nodes.set(current, { kind: "dir", mtime: 1_700_000_000 });
      }
    }
  };

  const dirSizeKb = (dirPath: string): number => {
    let bytes = 4096;
    const prefix = `${dirPath}/`;
    for (const [nodePath, node] of nodes.entries()) {
      if (nodePath.startsWith(prefix) && node.kind === "file") {
        bytes += node.sizeBytes;
      }
    }
    return Math.ceil(bytes / 1024);
  };

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => devices),
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: enqueueSpy,
    shell: vi.fn(async (_serial, command) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      commands.push(cmd);

      if (options.onShell !== undefined) {
        const custom = await options.onShell(cmd, nodes);
        if (custom !== undefined) {
          return custom;
        }
      }

      // 1. Atomic move command (must be matched before generic probe because both start with "if ")
      if (cmd.includes("mv -n -T ")) {
        const mvMatch = /mv -n -T ('(?:[^']|'\\'')*') ('(?:[^']|'\\'')*')/.exec(cmd);
        const from = unquotePosixArg(mvMatch?.[1] ?? "");
        const to = unquotePosixArg(mvMatch?.[2] ?? "");

        const checkAncestorsSymlink = (p: string): boolean => {
          const parts = p.slice("/sdcard".length).split("/").filter(Boolean);
          let cur = "/sdcard";
          for (const part of parts) {
            cur = `${cur}/${part}`;
            if (nodes.get(cur)?.kind === "symlink") {
              return true;
            }
          }
          return false;
        };

        if (checkAncestorsSymlink(from)) {
          return { stdout: "PALMO_ERR_SYMLINK\n", stderr: "", exitCode: 2, truncated: false };
        }
        const existing = nodes.get(from);
        if (existing === undefined) {
          return { stdout: "PALMO_ERR_MISSING_SRC\n", stderr: "", exitCode: 3, truncated: false };
        }
        if (checkAncestorsSymlink(to)) {
          return { stdout: "PALMO_ERR_SYMLINK\n", stderr: "", exitCode: 2, truncated: false };
        }
        if (nodes.has(to)) {
          return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
        }

        nodes.delete(from);
        nodes.set(to, existing);
        if (existing.kind === "dir") {
          const fromPrefix = `${from}/`;
          const children = [...nodes.entries()].filter(([p]) => p.startsWith(fromPrefix));
          for (const [childPath, childNode] of children) {
            nodes.delete(childPath);
            nodes.set(`${to}/${childPath.slice(fromPrefix.length)}`, childNode);
          }
        }
        return { stdout: "PALMO_MOVED\n", stderr: "", exitCode: 0, truncated: false };
      }

      // 2. Storage probe command
      if (cmd.startsWith("if ")) {
        const symlinkMatches = [...cmd.matchAll(/\[ -L ('(?:[^']|'\\'')*') \]/g)];
        for (const m of symlinkMatches) {
          const p = unquotePosixArg(m[1] ?? "");
          if (nodes.get(p)?.kind === "symlink") {
            return { stdout: "symlink\n", stderr: "", exitCode: 0, truncated: false };
          }
        }
        const dirMatch = /\[ -d ('(?:[^']|'\\'')*') \]/.exec(cmd);
        const target = unquotePosixArg(dirMatch?.[1] ?? "");
        const node = nodes.get(target);
        if (node === undefined) {
          return { stdout: "missing\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (node.kind === "symlink") {
          return { stdout: "symlink\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: `${node.kind}\n`, stderr: "", exitCode: 0, truncated: false };
      }

      const argv = splitShellArgs(cmd);
      const bin = argv[0];

      // 2. du -k -s <target> (trash directory summary)
      if (bin === "du") {
        const target = argv[argv.length - 1] ?? "";
        if (argv.includes("-s")) {
          if (!nodes.has(target)) {
            return { stdout: "", stderr: `du: ${target}: No such file or directory\n`, exitCode: 1, truncated: false };
          }
          return {
            stdout: `${dirSizeKb(target)}\t${target}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: "",
          stderr: `unexpected direct du invocation: ${cmd}\n`,
          exitCode: 1,
          truncated: false,
        };
      }

      // 3. find ...
      if (bin === "find") {
        const hasH = argv[1] === "-H";
        const target = hasH ? (argv[2] ?? "") : (argv[1] ?? "");
        const prefix = `${target}/`;

        // analyzeStorage immediate subdirectories:
        // find -H <target> -mindepth 1 -maxdepth 1 -type d -exec du -k -s -- {} +
        if (argv.includes("-maxdepth") && argv.includes("du")) {
          const expectedTail = [
            "-mindepth",
            "1",
            "-maxdepth",
            "1",
            "-type",
            "d",
            "-exec",
            "du",
            "-k",
            "-s",
            "--",
            "{}",
            "+",
          ];
          const actualTail = argv.slice(3);
          if (
            !hasH ||
            actualTail.length !== expectedTail.length ||
            actualTail.some((arg, idx) => arg !== expectedTail[idx])
          ) {
            return {
              stdout: "",
              stderr: `unexpected find-du flags: ${cmd}\n`,
              exitCode: 1,
              truncated: false,
            };
          }
          const directDirs = [...nodes.entries()]
            .filter(
              ([p, n]) =>
                n.kind === "dir" && p.startsWith(prefix) && !p.slice(prefix.length).includes("/"),
            )
            .map(([p]) => `${dirSizeKb(p)}\t${p}`);
          return {
            stdout: directDirs.length > 0 ? `${directDirs.join("\n")}\n` : "",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }

        // listStorage: -mindepth 1 -maxdepth 1 -exec stat -c %F|%s|%Y|%n {} +
        if (argv.includes("-maxdepth")) {
          const lines: string[] = [];
          for (const [p, n] of nodes.entries()) {
            if (!p.startsWith(prefix) || p.slice(prefix.length).includes("/")) {
              continue;
            }
            const kindLabel =
              n.kind === "dir"
                ? "directory"
                : n.kind === "symlink"
                  ? "symbolic link"
                  : n.sizeBytes === 0
                    ? "regular empty file"
                    : "regular file";
            const size = n.kind === "file" ? n.sizeBytes : 4096;
            const mtime = n.mtime ?? 1_700_000_000;
            lines.push(`${kindLabel}|${size}|${mtime}|${p}`);
          }
          return {
            stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }

        // analyzeStorage files or APKs
        const onlyApk = argv.includes("*.apk");
        const sizeIdx = argv.indexOf("-size");
        let minExclusiveBytes = -1;
        if (sizeIdx !== -1) {
          const sizeSpec = argv[sizeIdx + 1] ?? "";
          const m = /^\+(\d+)c$/.exec(sizeSpec);
          if (m?.[1] !== undefined) {
            minExclusiveBytes = Number.parseInt(m[1], 10);
          }
        }

        const lines: string[] = [];
        for (const [p, n] of nodes.entries()) {
          if (n.kind !== "file" || !p.startsWith(prefix)) {
            continue;
          }
          if (onlyApk && !p.toLowerCase().endsWith(".apk")) {
            continue;
          }
          if (n.sizeBytes <= minExclusiveBytes) {
            continue;
          }
          lines.push(`${n.sizeBytes} ${p}`);
        }
        return {
          stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      // 4. mkdir -p <dir>
      if (bin === "mkdir") {
        const target = argv[argv.length - 1] ?? "";
        ensureDirAncestors(target);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }

      // 5. mv <from> <to>
      if (bin === "mv") {
        const from = argv[1] ?? "";
        const to = argv[2] ?? "";
        const existing = nodes.get(from);
        if (existing === undefined) {
          return {
            stdout: "",
            stderr: `mv: ${from}: No such file or directory\n`,
            exitCode: 1,
            truncated: false,
          };
        }
        nodes.delete(from);
        nodes.set(to, existing);
        if (existing.kind === "dir") {
          const fromPrefix = `${from}/`;
          const children = [...nodes.entries()].filter(([p]) => p.startsWith(fromPrefix));
          for (const [childPath, childNode] of children) {
            nodes.delete(childPath);
            nodes.set(`${to}/${childPath.slice(fromPrefix.length)}`, childNode);
          }
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }

      // 6. rmdir <dir>
      if (bin === "rmdir") {
        const target = argv[1] ?? "";
        const node = nodes.get(target);
        if (node === undefined || node.kind !== "dir") {
          return { stdout: "", stderr: `rmdir: ${target}: Not a directory\n`, exitCode: 1, truncated: false };
        }
        const prefix = `${target}/`;
        const hasChild = [...nodes.keys()].some((p) => p.startsWith(prefix));
        if (hasChild) {
          return { stdout: "", stderr: `rmdir: ${target}: Directory not empty\n`, exitCode: 1, truncated: false };
        }
        nodes.delete(target);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }

      return { stdout: "", stderr: `unsupported command: ${cmd}\n`, exitCode: 1, truncated: false };
    }),
  };

  return { transport, nodes, commands, enqueueSpy };
}

describe("Storage path sandbox validation & normalization", () => {
  it("canonicalizes /sdcard and /storage/emulated/0 cleanly and preserves safe filenames", () => {
    expect(normalizeStoragePath("/sdcard")).toBe("/sdcard");
    expect(normalizeStoragePath("/sdcard/")).toBe("/sdcard");
    expect(normalizeStoragePath("/storage/emulated/0")).toBe("/sdcard");
    expect(normalizeStoragePath("/storage/emulated/0/")).toBe("/sdcard");
    expect(normalizeStoragePath("/storage/emulated/0/Download/My App (v2).apk")).toBe(
      "/sdcard/Download/My App (v2).apk",
    );
    expect(normalizeStoragePath("/sdcard/Download/")).toBe("/sdcard/Download");
    expect(normalizeStoragePath("/sdcard/Download/.nomedia")).toBe("/sdcard/Download/.nomedia");
    expect(normalizeStoragePath("/sdcard/Download/report..v2.pdf")).toBe(
      "/sdcard/Download/report..v2.pdf",
    );
  });

  it("rejects empty paths, NUL/control chars, backslashes, traversal segments, and non-/sdcard paths", () => {
    const invalidPaths = [
      "",
      "   ",
      "/",
      "/system",
      "/system/priv-app",
      "/data",
      "/data/local/tmp/file.txt",
      "/vendor/etc",
      "/sdcard2/file.txt",
      "/storage/emulated/01/file.txt",
      "/storage/emulated/10/file.txt",
      "Download/file.apk",
      "../etc/passwd",
      "/sdcard/.",
      "/sdcard/..",
      "/sdcard/Download/..",
      "/sdcard/Download/../DCIM",
      "/sdcard/Download/./a.txt",
      "/storage/emulated/0/../0/Download",
      "/sdcard\\Download\\a.txt",
      "\\sdcard\\Download",
      "/sdcard/Download/file\0.apk",
      "/sdcard/Download/file\nname.apk",
      "/sdcard/Download/file\rname.apk",
      "/sdcard/Download/file\tname.apk",
      "/sdcard/Download/file\u0080name.apk",
      "/sdcard/Download/file\u0085name.apk",
      "/sdcard/Download/file\u009bname.apk",
      "/sdcard/Download/file\u009fname.apk",
      "/sdcard/Download/file\u2028name.apk",
      `/sdcard/${"a".repeat(1030)}`,
    ];

    for (const raw of invalidPaths) {
      expect(() => normalizeStoragePath(raw)).toThrowError(PalmoError);
      try {
        normalizeStoragePath(raw);
      } catch (error) {
        expect(error).toMatchObject({ code: "INVALID_STORAGE_PATH", retryable: false });
      }
    }
  });

  it("forbids mutating /sdcard root or anything under /sdcard/.palmo-trash", () => {
    const blockedForMutation = [
      "/sdcard",
      "/sdcard/",
      "/storage/emulated/0",
      "/sdcard/.palmo-trash",
      "/sdcard/.palmo-trash/batch_1/0_old.apk",
      "/storage/emulated/0/.palmo-trash/batch_1",
      "/sdcard/.PALMO-TRASH/0_old.apk",
    ];

    for (const raw of blockedForMutation) {
      expect(() => validateStoragePath(raw, { forMutation: true })).toThrowError(PalmoError);
      try {
        validateStoragePath(raw, { forMutation: true });
      } catch (error) {
        expect(error).toMatchObject({ code: "INVALID_STORAGE_PATH", retryable: false });
      }
    }
  });
});

describe("Storage strict protected paths & PALMO_FORCE_STRICT", () => {
  it("blocks strict-mode trash and move on DCIM, Android/data|obb, WhatsApp backups/databases, and their ancestors", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport, commands } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/sample.txt": { kind: "file", sizeBytes: 100 },
      },
    });

    const protectedTargets = [
      "/sdcard/DCIM",
      "/sdcard/DCIM/Camera",
      "/sdcard/DCIM/Camera/IMG_001.jpg",
      "/sdcard/dcim/camera/IMG_002.jpg",
      "/sdcard/DCIM/Screenshots/shot.png",
      "/sdcard/Android",
      "/sdcard/Android/data",
      "/sdcard/Android/data/com.example.app/files",
      "/sdcard/Android/obb",
      "/sdcard/Android/obb/com.game/main.obb",
      "/sdcard/Android/media",
      "/sdcard/Android/media/com.whatsapp",
      "/sdcard/Android/media/com.whatsapp/WhatsApp",
      "/sdcard/Android/media/com.whatsapp/WhatsApp/Databases",
      "/sdcard/Android/media/com.whatsapp/WhatsApp/Databases/msgstore.db.crypt14",
      "/sdcard/Android/media/com.whatsapp/WhatsApp/Backups",
      "/sdcard/WhatsApp",
      "/sdcard/WhatsApp/Databases",
      "/sdcard/WhatsApp/Backups",
      "/sdcard/WhatsApp/Backups/chatsettings.db.crypt14",
    ];

    for (const target of protectedTargets) {
      await expect(
        trashStorage(transport, store, { paths: [target], dryRun: true, env: {} }),
      ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });

      await expect(
        moveStorage(transport, store, {
          from: target,
          to: "/sdcard/Archive/item",
          dryRun: true,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });

      await expect(
        moveStorage(transport, store, {
          from: "/sdcard/Download/sample.txt",
          to: target,
          dryRun: true,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    }

    // All rejections happened before touching ADB!
    expect(commands).toEqual([]);
  });

  it("allows open mode on protected paths only when PALMO_FORCE_STRICT is not set, and enforces PALMO_FORCE_STRICT=1|true", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/DCIM": { kind: "dir" },
        "/sdcard/DCIM/Camera": { kind: "dir" },
        "/sdcard/DCIM/Camera/test.jpg": { kind: "file", sizeBytes: 1234 },
      },
    });

    // open mode allowed without PALMO_FORCE_STRICT
    const openPreview = await trashStorage(transport, store, {
      paths: ["/sdcard/DCIM/Camera/test.jpg"],
      dryRun: true,
      guardMode: "open",
      env: {},
    });
    expect(openPreview.guardMode).toBe("open");
    expect(openPreview.planned).toHaveLength(1);

    // PALMO_FORCE_STRICT=1 or true blocks open mode even on dryRun
    for (const value of ["1", "true", "TRUE"]) {
      await expect(
        trashStorage(transport, store, {
          paths: ["/sdcard/DCIM/Camera/test.jpg"],
          dryRun: true,
          guardMode: "open",
          env: { PALMO_FORCE_STRICT: value },
        }),
      ).rejects.toThrowError(/FORCE_STRICT_ENFORCED/);

      await expect(
        moveStorage(transport, store, {
          from: "/sdcard/DCIM/Camera/test.jpg",
          to: "/sdcard/Archive/test.jpg",
          dryRun: true,
          guardMode: "open",
          env: { PALMO_FORCE_STRICT: value },
        }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
    }

    // Even in open mode, root /sdcard and /sdcard/.palmo-trash remain blocked
    await expect(
      trashStorage(transport, store, {
        paths: ["/sdcard"],
        dryRun: true,
        guardMode: "open",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_STORAGE_PATH" });

    await expect(
      trashStorage(transport, store, {
        paths: ["/sdcard/.palmo-trash/batch/0_x"],
        dryRun: true,
        guardMode: "open",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_STORAGE_PATH" });
  });
});

describe("analyzeStorage & listStorage (read-only metadata)", () => {
  it("parses du/stat outputs, caps limits, finds stale APKs and trash size, and tolerates Android permission warnings", async () => {
    const { transport, commands, enqueueSpy } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Movies": { kind: "dir" },
        "/sdcard/Movies/Big Video.mp4": { kind: "file", sizeBytes: 50 * 1024 * 1024 },
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/Old Installer.apk": { kind: "file", sizeBytes: 25 * 1024 * 1024 },
        "/sdcard/Download/tiny.APK": { kind: "file", sizeBytes: 2 * 1024 * 1024 },
        "/sdcard/Download/notes.txt": { kind: "file", sizeBytes: 512 },
        "/sdcard/DCIM": { kind: "dir" },
        "/sdcard/DCIM/Camera": { kind: "dir" },
        "/sdcard/DCIM/Camera/clip.mp4": { kind: "file", sizeBytes: 15 * 1024 * 1024 },
        "/sdcard/.palmo-trash": { kind: "dir" },
        "/sdcard/.palmo-trash/batch1": { kind: "dir" },
        "/sdcard/.palmo-trash/batch1/0_old.zip": { kind: "file", sizeBytes: 10 * 1024 * 1024 },
      },
      onShell: (cmd) => {
        if (
          cmd ===
          "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'"
        ) {
          return {
            stdout: [
              "51204\t/sdcard/Movies",
              "27652\t/sdcard/Download",
              "15364\t/sdcard/DCIM",
              "10244\t/sdcard/.palmo-trash",
            ].join("\n"),
            stderr: "du: /sdcard/Android/data: Permission denied\n",
            exitCode: 1,
            truncated: false,
          };
        }
        return undefined;
      },
    });

    const result = await analyzeStorage(transport, {
      path: "/storage/emulated/0",
      limit: 2,
      minSizeMb: 10,
    });

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(result.serial).toBe("EMU-STORE");
    expect(result.path).toBe(STORAGE_ROOT);
    expect(result.limit).toBe(2);
    expect(result.minSizeMb).toBe(10);

    // Top dirs sorted desc, capped at 2, excluding /sdcard itself and .palmo-trash
    expect(result.topDirectories).toEqual([
      { path: "/sdcard/Movies", sizeBytes: 51204 * 1024, sizeMb: 50 },
      { path: "/sdcard/Download", sizeBytes: 27652 * 1024, sizeMb: 27 },
    ]);

    // Largest files >= 10 MB, sorted desc, capped at 2, excluding .palmo-trash
    expect(result.largestFiles).toEqual([
      { path: "/sdcard/Movies/Big Video.mp4", sizeBytes: 50 * 1024 * 1024, sizeMb: 50 },
      { path: "/sdcard/Download/Old Installer.apk", sizeBytes: 25 * 1024 * 1024, sizeMb: 25 },
    ]);

    // Cleanup candidates: all .apk/.APK under /sdcard/Download + .palmo-trash size
    expect(result.cleanupCandidates.staleApks).toEqual([
      { path: "/sdcard/Download/Old Installer.apk", sizeBytes: 25 * 1024 * 1024, sizeMb: 25 },
      { path: "/sdcard/Download/tiny.APK", sizeBytes: 2 * 1024 * 1024, sizeMb: 2 },
    ]);
    expect(result.cleanupCandidates.trashPath).toBe(STORAGE_TRASH_ROOT);
    expect(result.cleanupCandidates.trashSizeBytes).toBeGreaterThanOrEqual(10 * 1024 * 1024);

    // Emits Toybox-safe find -exec du -k -s -- {} + (never du -d 1) and never invokes cat/head/tail/rm
    expect(commands).toContain(
      "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'",
    );
    expect(commands.some((c) => c.includes("'-d' '1'"))).toBe(false);
    expect(commands.some((c) => /\b(cat|head|tail|rm)\b/.test(c))).toBe(false);
  });

  it("uses find -H ... -mindepth 1 -maxdepth 1 -type d -exec du -k -s -- {} + (never du -d 1) and returns all sibling dirs despite Android/data Permission denied", async () => {
    const expectedDirDuCmd =
      "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'";
    const { transport, commands } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Android": { kind: "dir" },
        "/sdcard/DCIM": { kind: "dir" },
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Movies": { kind: "dir" },
        "/sdcard/Music": { kind: "dir" },
        "/sdcard/Pictures": { kind: "dir" },
        "/sdcard/WhatsApp": { kind: "dir" },
      },
      onShell: (cmd) => {
        if (cmd === expectedDirDuCmd) {
          return {
            stdout: [
              "12288\t/sdcard/Android",
              "204800\t/sdcard/DCIM",
              "102400\t/sdcard/Download",
              "51200\t/sdcard/Movies",
              "4096\t/sdcard/Music",
              "30720\t/sdcard/Pictures",
              "81920\t/sdcard/WhatsApp",
            ].join("\n"),
            stderr: [
              "find: /sdcard/Android/data: Permission denied",
              "du: /sdcard/Android/data/com.example.app/files: Permission denied",
            ].join("\n"),
            exitCode: 1,
            truncated: false,
          };
        }
        return undefined;
      },
    });

    const result = await analyzeStorage(transport, { path: "/sdcard", limit: 20 });

    expect(commands).toContain(expectedDirDuCmd);
    expect(commands.some((c) => c.includes("'-d' '1'") || c.startsWith("'du' '-k' '-H'"))).toBe(
      false,
    );
    expect(result.topDirectories).toEqual([
      { path: "/sdcard/DCIM", sizeBytes: 204800 * 1024, sizeMb: 200 },
      { path: "/sdcard/Download", sizeBytes: 102400 * 1024, sizeMb: 100 },
      { path: "/sdcard/WhatsApp", sizeBytes: 81920 * 1024, sizeMb: 80 },
      { path: "/sdcard/Movies", sizeBytes: 51200 * 1024, sizeMb: 50 },
      { path: "/sdcard/Pictures", sizeBytes: 30720 * 1024, sizeMb: 30 },
      { path: "/sdcard/Android", sizeBytes: 12288 * 1024, sizeMb: 12 },
      { path: "/sdcard/Music", sizeBytes: 4096 * 1024, sizeMb: 4 },
    ]);
  });

  it("returns topDirectories: [] cleanly when target directory has 0 subdirectories", async () => {
    const expectedDirDuCmd =
      "'find' '-H' '/sdcard/LeafFolder' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'";
    const { transport, commands } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/LeafFolder": { kind: "dir" },
        "/sdcard/LeafFolder/archive.zip": { kind: "file", sizeBytes: 15 * 1024 * 1024 },
      },
    });

    const result = await analyzeStorage(transport, {
      path: "/sdcard/LeafFolder",
      minSizeMb: 10,
    });

    expect(commands).toContain(expectedDirDuCmd);
    expect(result.topDirectories).toEqual([]);
    expect(result.largestFiles).toEqual([
      { path: "/sdcard/LeafFolder/archive.zip", sizeBytes: 15 * 1024 * 1024, sizeMb: 15 },
    ]);
  });

  it("rejects non-permission stderr errors from find or du with STORAGE_OPERATION_FAILED", async () => {
    const expectedDirDuCmd =
      "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'";
    const errorCases = [
      {
        label: "find invalid option",
        stderr: "find: unknown option -z\n",
      },
      {
        label: "find mixed permission warning and fatal error",
        stderr: "find: /sdcard/Android/data: Permission denied\nfind: /sdcard/Broken: I/O error\n",
      },
      {
        label: "du non-permission error",
        stderr: "du: /sdcard/Download: I/O error\n",
      },
    ];

    for (const tc of errorCases) {
      const { transport } = createVirtualStorageTransport({
        initialNodes: { "/sdcard/Download": { kind: "dir" } },
        onShell: (cmd) => {
          if (cmd === expectedDirDuCmd) {
            return {
              stdout: "100\t/sdcard/Download\n",
              stderr: tc.stderr,
              exitCode: 1,
              truncated: false,
            };
          }
          return undefined;
        },
      });

      await expect(analyzeStorage(transport, { path: "/sdcard" }), tc.label).rejects.toMatchObject({
        code: "STORAGE_OPERATION_FAILED",
        retryable: false,
      });
    }
  });

  it("lists direct entries cleanly with dirs-first sorting, pipe-in-name safety, symlink filtering, and truncation", async () => {
    const { transport, enqueueSpy } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir", mtime: 1_730_000_000 },
        "/sdcard/Download/Subfolder": { kind: "dir", mtime: 1_730_000_010 },
        "/sdcard/Download/A | Report.pdf": { kind: "file", sizeBytes: 2048, mtime: 1_730_000_020 },
        "/sdcard/Download/empty.txt": { kind: "file", sizeBytes: 0, mtime: 1_730_000_030 },
        "/sdcard/Download/link_out": { kind: "symlink", target: "/data/local/tmp" },
        "/sdcard/Download/Subfolder/nested.txt": { kind: "file", sizeBytes: 999 },
      },
    });

    const full = await listStorage(transport, { path: "/sdcard/Download", limit: 10 });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(full.truncated).toBe(false);
    expect(full.count).toBe(3);
    expect(full.entries).toEqual([
      {
        name: "Subfolder",
        path: "/sdcard/Download/Subfolder",
        kind: "dir",
        sizeBytes: 4096,
        modifiedEpochSec: 1_730_000_010,
      },
      {
        name: "A | Report.pdf",
        path: "/sdcard/Download/A | Report.pdf",
        kind: "file",
        sizeBytes: 2048,
        modifiedEpochSec: 1_730_000_020,
      },
      {
        name: "empty.txt",
        path: "/sdcard/Download/empty.txt",
        kind: "file",
        sizeBytes: 0,
        modifiedEpochSec: 1_730_000_030,
      },
    ]);

    const capped = await listStorage(transport, { path: "/sdcard/Download", limit: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.count).toBe(2);
    expect(capped.entries).toHaveLength(2);

    // Rejects invalid limits and symlink targets
    await expect(listStorage(transport, { limit: 201 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
    });
    await expect(listStorage(transport, { path: "/sdcard/Download/link_out" })).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
    });
  });

  it("handles edge-case parser inputs safely", () => {
    expect(
      parseDuDirectoriesOutput(
        "100\t/sdcard//Download/\n50\t/sdcard/.palmo-trash\n200\t/sdcard\n",
        "/sdcard",
        10,
      ),
    ).toEqual([{ path: "/sdcard/Download", sizeBytes: 102400, sizeMb: 0.1 }]);

    expect(
      parseStatFilesOutput(
        "2097152 /sdcard/Download/big.apk\n100 /sdcard/Download/small.apk\n5000000 /sdcard/.palmo-trash/h1/0_big.apk\n",
        "/sdcard",
        { minSizeBytes: 1024 * 1024, limit: 10 },
      ),
    ).toEqual([{ path: "/sdcard/Download/big.apk", sizeBytes: 2097152, sizeMb: 2 }]);

    expect(
      parseListStorageOutput(
        [
          "regular file|500|bad-mtime|/sdcard/Download/doc.txt",
          "symbolic link|10|1700000000|/sdcard/Download/sym",
        ].join("\n"),
        "/sdcard/Download",
        50,
      ),
    ).toEqual({
      truncated: false,
      entries: [
        {
          name: "doc.txt",
          path: "/sdcard/Download/doc.txt",
          kind: "file",
          sizeBytes: 500,
          modifiedEpochSec: null,
        },
      ],
    });
  });

  it("preserves trailing spaces in filenames distinctly across listStorage, analyzeStorage, and trashStorage", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport, nodes } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/foto": { kind: "file", sizeBytes: 12 * 1024 * 1024, mtime: 1_700_000_001 },
        "/sdcard/Download/foto ": { kind: "file", sizeBytes: 15 * 1024 * 1024, mtime: 1_700_000_002 },
      },
    });

    const listed = await listStorage(transport, { path: "/sdcard/Download" });
    expect(listed.entries.map((e) => e.path).sort()).toEqual([
      "/sdcard/Download/foto",
      "/sdcard/Download/foto ",
    ]);

    const analyzed = await analyzeStorage(transport, { path: "/sdcard/Download", minSizeMb: 10 });
    expect(analyzed.largestFiles.map((f) => f.path)).toEqual([
      "/sdcard/Download/foto ",
      "/sdcard/Download/foto",
    ]);

    // Trashing "/sdcard/Download/foto " leaves "/sdcard/Download/foto" untouched!
    const trashed = await trashStorage(transport, store, {
      paths: ["/sdcard/Download/foto "],
      dryRun: false,
      env: {},
    });
    expect(trashed.moved).toHaveLength(1);
    expect(trashed.moved[0]?.originalPath).toBe("/sdcard/Download/foto ");
    expect(nodes.has("/sdcard/Download/foto")).toBe(true);
    expect(nodes.has("/sdcard/Download/foto ")).toBe(false);
  });

  it("does not mask fatal scan stderr behind non-empty stdout", async () => {
    const { transport } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
      },
      onShell: (cmd) => {
        if (
          cmd ===
          "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'"
        ) {
          return {
            stdout: "100\t/sdcard/Download\n",
            stderr: "du: /sdcard/Broken: I/O error\n",
            exitCode: 1,
            truncated: false,
          };
        }
        return undefined;
      },
    });

    await expect(analyzeStorage(transport, { path: "/sdcard" })).rejects.toMatchObject({
      code: "STORAGE_OPERATION_FAILED",
      retryable: false,
    });
  });

  it("executes probes and read-only scans concurrently with allowConcurrent: true on SerialQueue", async () => {
    const queue = new SerialQueue();
    const { transport: baseTransport } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Movies": { kind: "dir" },
        "/sdcard/Movies/clip.mp4": { kind: "file", sizeBytes: 25 * 1024 * 1024 },
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/installer.apk": { kind: "file", sizeBytes: 12 * 1024 * 1024 },
        "/sdcard/.palmo-trash": { kind: "dir" },
        "/sdcard/.palmo-trash/h1": { kind: "dir" },
        "/sdcard/.palmo-trash/h1/0_old.bin": { kind: "file", sizeBytes: 2 * 1024 * 1024 },
      },
    });

    const recordedOpts: Array<ShellExecOptions | undefined> = [];
    let activeProbes = 0;
    let peakProbes = 0;
    let releaseProbes!: () => void;
    const allProbesActive = new Promise<void>((resolve) => {
      releaseProbes = resolve;
    });

    let activeScans = 0;
    let peakScans = 0;
    let releaseScans!: () => void;
    const allScansActive = new Promise<void>((resolve) => {
      releaseScans = resolve;
    });

    const concurrentTransport: AdbTransport = {
      ...baseTransport,
      enqueue: (serial, task) => queue.enqueue(serial, task),
      shell: vi.fn((serial, command, options) => {
        recordedOpts.push(options);
        return queue.enqueue(
          serial,
          async () => {
            const cmd = Array.isArray(command) ? command.join(" ") : command;
            if (cmd.startsWith("if [ -d ") || cmd.startsWith("if [ -L ")) {
              activeProbes += 1;
              peakProbes = Math.max(peakProbes, activeProbes);
              if (activeProbes === 3) {
                releaseProbes();
              }
              await allProbesActive;
              try {
                return await baseTransport.shell(serial, command, options);
              } finally {
                activeProbes -= 1;
              }
            }

            activeScans += 1;
            peakScans = Math.max(peakScans, activeScans);
            if (activeScans === 4) {
              releaseScans();
            }
            await allScansActive;
            try {
              return await baseTransport.shell(serial, command, options);
            } finally {
              activeScans -= 1;
            }
          },
          options?.allowConcurrent === true ? { concurrent: true } : undefined,
        );
      }),
    };

    const result = await analyzeStorage(concurrentTransport, {
      path: "/sdcard",
      limit: 10,
      minSizeMb: 10,
      timeoutMs: 12_345,
    });

    expect(peakProbes).toBe(3);
    expect(peakScans).toBe(4);
    expect(recordedOpts).toHaveLength(7);
    for (const opt of recordedOpts) {
      expect(opt).toEqual({ timeoutMs: 12_345, allowConcurrent: true });
    }
    expect(result).toMatchObject({
      serial: "EMU-STORE",
      path: "/sdcard",
      topDirectories: [
        { path: "/sdcard/Movies", sizeMb: 25 },
        { path: "/sdcard/Download", sizeMb: 12 },
      ],
      largestFiles: [
        { path: "/sdcard/Movies/clip.mp4", sizeMb: 25 },
        { path: "/sdcard/Download/installer.apk", sizeMb: 12 },
      ],
      cleanupCandidates: {
        staleApks: [{ path: "/sdcard/Download/installer.apk", sizeMb: 12 }],
        trashPath: STORAGE_TRASH_ROOT,
        trashSizeMb: 2,
      },
    });
  });

  it("enforces deterministic probe error priority and aborts before launching scans", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly targetPath: string;
      readonly initialNodes: Readonly<Record<string, VirtualNode>>;
      readonly failTargetProbe?: boolean;
      readonly expectedCode: string;
      readonly expectedMessage: string;
    }> = [
      {
        label: "symlink target",
        targetPath: "/sdcard/Link",
        initialNodes: { "/sdcard/Link": { kind: "symlink", target: "/data" } },
        expectedCode: "POLICY_BLOCKED",
        expectedMessage: 'Refusing to analyze symlink path "/sdcard/Link".',
      },
      {
        label: "missing target",
        targetPath: "/sdcard/Missing",
        initialNodes: {},
        expectedCode: "STORAGE_NOT_FOUND",
        expectedMessage: 'Storage path "/sdcard/Missing" does not exist.',
      },
      {
        label: "file (not-dir) target",
        targetPath: "/sdcard/note.txt",
        initialNodes: { "/sdcard/note.txt": { kind: "file", sizeBytes: 128 } },
        expectedCode: "STORAGE_NOT_DIRECTORY",
        expectedMessage: 'Storage path "/sdcard/note.txt" is not a directory.',
      },
      {
        label: "target probe rejection",
        targetPath: "/sdcard",
        initialNodes: {},
        failTargetProbe: true,
        expectedCode: "ADB_COMMAND_FAILED",
        expectedMessage: "target-probe-boom",
      },
    ];

    for (const tc of cases) {
      const isProbeCmd = (c: string): boolean =>
        c.startsWith("if [ -d ") || c.startsWith("if [ -L ");
      const { transport, commands } = createVirtualStorageTransport({
        initialNodes: tc.initialNodes,
        onShell: (cmd) => {
          if (isProbeCmd(cmd)) {
            if (tc.failTargetProbe === true && cmd.includes(`'${tc.targetPath}'`)) {
              throw new PalmoError({
                code: "ADB_COMMAND_FAILED",
                message: "target-probe-boom",
                retryable: false,
              });
            }
            if (cmd.includes("'/sdcard/Download'")) {
              throw new PalmoError({
                code: "ADB_COMMAND_FAILED",
                message: "download-probe-boom",
                retryable: false,
              });
            }
            if (cmd.includes("'/sdcard/.palmo-trash'")) {
              throw new PalmoError({
                code: "ADB_COMMAND_FAILED",
                message: "trash-probe-boom",
                retryable: false,
              });
            }
          }
          return undefined;
        },
      });

      await expect(
        analyzeStorage(transport, { path: tc.targetPath }),
        tc.label,
      ).rejects.toMatchObject({
        code: tc.expectedCode,
        message: tc.expectedMessage,
      });

      const scanCommands = commands.filter((c) => !isProbeCmd(c));
      expect(scanCommands, `${tc.label} must not launch scans`).toEqual([]);
    }

    // Valid target dir + both Download and Trash probes failing -> Download error wins, zero scans
    const isProbeCmd = (c: string): boolean =>
      c.startsWith("if [ -d ") || c.startsWith("if [ -L ");
    const { transport: dlFailTransport, commands: dlFailCommands } = createVirtualStorageTransport({
      initialNodes: {},
      onShell: (cmd) => {
        if (isProbeCmd(cmd) && cmd.includes("'/sdcard/Download'")) {
          throw new PalmoError({
            code: "ADB_COMMAND_FAILED",
            message: "download-probe-failed",
            retryable: false,
          });
        }
        if (isProbeCmd(cmd) && cmd.includes("'/sdcard/.palmo-trash'")) {
          throw new PalmoError({
            code: "ADB_COMMAND_FAILED",
            message: "trash-probe-failed",
            retryable: false,
          });
        }
        return undefined;
      },
    });
    await expect(analyzeStorage(dlFailTransport, { path: "/sdcard" })).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
      message: "download-probe-failed",
    });
    expect(dlFailCommands.filter((c) => !isProbeCmd(c))).toEqual([]);
  });

  it("enforces deterministic scan error priority (du -> find -> apk -> trashDu)", async () => {
    const baseNodes: Readonly<Record<string, VirtualNode>> = {
      "/sdcard/Download": { kind: "dir" },
      "/sdcard/.palmo-trash": { kind: "dir" },
    };

    const failSet = async (failures: {
      readonly du?: boolean;
      readonly find?: boolean;
      readonly apk?: boolean;
      readonly trashDu?: boolean;
    }): Promise<void> => {
      const { transport } = createVirtualStorageTransport({
        initialNodes: baseNodes,
        onShell: (cmd) => {
          if (
            failures.du === true &&
            cmd ===
              "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'"
          ) {
            return { stdout: "", stderr: "du-failed\n", exitCode: 1, truncated: false };
          }
          if (
            failures.find === true &&
            cmd.startsWith("'find' '-H' '/sdcard' '-type' 'f'") &&
            !cmd.includes("*.apk")
          ) {
            throw new PalmoError({
              code: "ADB_COMMAND_FAILED",
              message: "find-failed",
              retryable: false,
            });
          }
          if (failures.apk === true && cmd.includes("'*.apk'")) {
            throw new PalmoError({
              code: "ADB_COMMAND_FAILED",
              message: "apk-failed",
              retryable: false,
            });
          }
          if (failures.trashDu === true && cmd.startsWith("'du' '-k' '-s'")) {
            throw new PalmoError({
              code: "ADB_COMMAND_FAILED",
              message: "trash-du-failed",
              retryable: false,
            });
          }
          return undefined;
        },
      });
      await analyzeStorage(transport, { path: "/sdcard" });
    };

    await expect(
      failSet({ du: true, find: true, apk: true, trashDu: true }),
    ).rejects.toMatchObject({
      code: "STORAGE_OPERATION_FAILED",
      message: expect.stringContaining("du-failed"),
    });

    await expect(
      failSet({ find: true, apk: true, trashDu: true }),
    ).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
      message: "find-failed",
    });

    await expect(failSet({ apk: true, trashDu: true })).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
      message: "apk-failed",
    });

    await expect(failSet({ trashDu: true })).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
      message: "trash-du-failed",
    });
  });

  it("keeps default analyze (limit=20) and list (limit=50) JSON payloads comfortably under 8 KB", async () => {
    const initialNodes: Record<string, VirtualNode> = {
      "/sdcard/Download": { kind: "dir", mtime: 1_700_000_000 },
      "/sdcard/.palmo-trash": { kind: "dir", mtime: 1_700_000_000 },
    };
    for (let i = 1; i <= 20; i += 1) {
      const idx = String(i).padStart(2, "0");
      initialNodes[`/sdcard/Folder_${idx}`] = { kind: "dir", mtime: 1_700_000_000 + i };
      initialNodes[`/sdcard/Folder_${idx}/video_${idx}.mp4`] = {
        kind: "file",
        sizeBytes: (10 + i) * 1024 * 1024,
        mtime: 1_700_000_000 + i,
      };
    }
    for (let i = 1; i <= 50; i += 1) {
      const idx = String(i).padStart(2, "0");
      initialNodes[`/sdcard/Download/package_${idx}.apk`] = {
        kind: "file",
        sizeBytes: (1 + i) * 1024 * 1024,
        mtime: 1_700_000_100 + i,
      };
    }

    const { transport } = createVirtualStorageTransport({ initialNodes });
    const analyzed = await analyzeStorage(transport, { path: "/sdcard" });
    const listed = await listStorage(transport, { path: "/sdcard/Download" });

    expect(analyzed.topDirectories).toHaveLength(20);
    expect(analyzed.largestFiles).toHaveLength(20);
    expect(analyzed.cleanupCandidates.staleApks).toHaveLength(20);
    expect(listed.entries).toHaveLength(50);

    const analyzeBytes = Buffer.byteLength(JSON.stringify(analyzed), "utf8");
    const listBytes = Buffer.byteLength(JSON.stringify(listed), "utf8");
    expect(analyzeBytes).toBeLessThan(8192);
    expect(listBytes).toBeLessThan(8192);
  });
});

describe("trashStorage & moveStorage (dry-run, apply, crash-safe history, and undo)", () => {
  it("supports dry-run by default and reversible quarantine + undo with rmdir cleanup (never rm -rf)", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport, nodes, commands } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/old's app.apk": { kind: "file", sizeBytes: 4096 },
        "/sdcard/Temp": { kind: "dir" },
        "/sdcard/Temp/CacheDir": { kind: "dir" },
        "/sdcard/Temp/CacheDir/blob.bin": { kind: "file", sizeBytes: 8192 },
      },
    });

    // 1. Default dryRun=true makes zero mutations and writes zero history
    const dryRes = await trashStorage(transport, store, {
      paths: [
        "/sdcard/Download/old's app.apk",
        "/sdcard/Temp/CacheDir",
        "/sdcard/Download/missing.apk",
        "/sdcard/Download/old's app.apk",
      ],
      env: {},
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.historyId).toBeNull();
    expect(dryRes.planned).toHaveLength(2);
    expect(dryRes.moved).toEqual([]);
    expect(dryRes.skipped.map((s) => s.reason)).toEqual(["DUPLICATE_TARGET", "NOT_FOUND"]);
    expect(await store.list()).toEqual([]);
    expect(commands.some((c) => c.includes("mv -n -T ") || c.startsWith("'mkdir'"))).toBe(false);

    // 2. Apply moves into /sdcard/.palmo-trash/<historyId>/ and escapes single quotes safely
    const applyRes = await trashStorage(transport, store, {
      paths: ["/sdcard/Download/old's app.apk", "/sdcard/Temp/CacheDir"],
      dryRun: false,
      env: {},
    });
    expect(applyRes.dryRun).toBe(false);
    expect(applyRes.historyId).not.toBeNull();
    expect(applyRes.moved).toHaveLength(2);
    expect(applyRes.moved[0]?.trashPath).toBe(
      `/sdcard/.palmo-trash/${applyRes.historyId}/0_old_s_app.apk`,
    );
    expect(applyRes.moved[1]?.trashPath).toBe(
      `/sdcard/.palmo-trash/${applyRes.historyId}/1_CacheDir`,
    );
    expect(nodes.has("/sdcard/Download/old's app.apk")).toBe(false);
    expect(nodes.has("/sdcard/Temp/CacheDir")).toBe(false);
    expect(nodes.has(`/sdcard/.palmo-trash/${applyRes.historyId}/0_old_s_app.apk`)).toBe(true);
    expect(nodes.has(`/sdcard/.palmo-trash/${applyRes.historyId}/1_CacheDir/blob.bin`)).toBe(true);
    expect(commands.some((c) => c.includes("'\\''"))).toBe(true);
    expect(commands.some((c) => /\brm\b/.test(c))).toBe(false);

    // 3. Undo restores both entries in LIFO order and cleans up empty batch dir with rmdir
    const undoRes = await undoHistory(transport, store, applyRes.historyId!);
    expect(undoRes.revertedCount).toBe(2);
    expect(undoRes.steps[0]?.entry.type).toBe("storage_trash");
    expect(nodes.has("/sdcard/Download/old's app.apk")).toBe(true);
    expect(nodes.has("/sdcard/Temp/CacheDir")).toBe(true);
    expect(nodes.has("/sdcard/Temp/CacheDir/blob.bin")).toBe(true);
    expect(nodes.has(`/sdcard/.palmo-trash/${applyRes.historyId}`)).toBe(false);
    expect(commands.some((c) => c.startsWith("'rmdir'"))).toBe(true);
    expect(commands.some((c) => /\brm\b/.test(c))).toBe(false);
  });

  it("refuses symlinks (direct and ancestor), existing trash destinations, and overlapping batch paths", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/sym.apk": { kind: "symlink", target: "/sdcard/DCIM/Camera" },
        "/sdcard/LinkDir": { kind: "symlink", target: "/sdcard/DCIM" },
        "/sdcard/LinkDir/child.txt": { kind: "file", sizeBytes: 10 },
        "/sdcard/Folder": { kind: "dir" },
        "/sdcard/Folder/nested.txt": { kind: "file", sizeBytes: 10 },
      },
    });

    await expect(
      trashStorage(transport, store, { paths: ["/sdcard/Download/sym.apk"], dryRun: false, env: {} }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });

    await expect(
      trashStorage(transport, store, { paths: ["/sdcard/LinkDir/child.txt"], dryRun: false, env: {} }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });

    await expect(
      trashStorage(transport, store, {
        paths: ["/sdcard/Folder", "/sdcard/Folder/nested.txt"],
        dryRun: true,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
  });

  it("persists history incrementally before each trash move, reconciles proven no-effect failures, and preserves uncertain failures", async () => {
    // Case A: First item fails with proven no-effect -> empty history removed & batch dir rmdir'd
    const storeA = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport: transportA, nodes: nodesA } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/a.apk": { kind: "file", sizeBytes: 100 },
      },
      onShell: (cmd) => {
        if (cmd.includes("mv -n -T ")) {
          return { stdout: "", stderr: "mv: Permission denied\n", exitCode: 1, truncated: false };
        }
        return undefined;
      },
    });

    await expect(
      trashStorage(transportA, storeA, {
        paths: ["/sdcard/Download/a.apk"],
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_STEP_FAILED" });
    expect(await storeA.list()).toEqual([]);
    expect([...nodesA.keys()].filter((p) => p.startsWith("/sdcard/.palmo-trash/"))).toEqual([]);

    // Case B: Item 0 succeeds, item 1 fails with proven no-effect -> keeps only item 0 in history
    const storeB = new HistoryStore({ dataDir: createTempDataDir() });
    const preMoveSnapshotCounts: number[] = [];
    let moveCount = 0;
    const { transport: transportB } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/a.apk": { kind: "file", sizeBytes: 100 },
        "/sdcard/Download/b.apk": { kind: "file", sizeBytes: 200 },
      },
      onShell: async (cmd) => {
        if (cmd.includes("mv -n -T ")) {
          const currentRecords = await storeB.list();
          preMoveSnapshotCounts.push(currentRecords[0]?.entries.length ?? 0);
          moveCount += 1;
          if (moveCount === 2) {
            return { stdout: "", stderr: "mv: Permission denied\n", exitCode: 1, truncated: false };
          }
        }
        return undefined;
      },
    });

    await expect(
      trashStorage(transportB, storeB, {
        paths: ["/sdcard/Download/a.apk", "/sdcard/Download/b.apk"],
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_STEP_FAILED" });

    // Verified incremental persistence: 1 entry written before mv #1, 2 entries written before mv #2
    expect(preMoveSnapshotCounts).toEqual([1, 2]);
    const recordsB = await storeB.list();
    expect(recordsB).toHaveLength(1);
    expect(recordsB[0]?.entries).toHaveLength(1);
    expect(recordsB[0]?.entries[0]).toMatchObject({
      type: "storage_trash",
      originalPath: "/sdcard/Download/a.apk",
    });

    // Case C: Transport timeout / throw during mv -> uncertain outcome preserved for undo!
    const storeC = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport: transportC } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/uncertain.apk": { kind: "file", sizeBytes: 100 },
      },
      onShell: (cmd) => {
        if (cmd.includes("mv -n -T ")) {
          throw new PalmoError({
            code: "ADB_TIMEOUT",
            message: "Shell command timed out.",
            retryable: true,
          });
        }
        return undefined;
      },
    });

    await expect(
      trashStorage(transportC, storeC, {
        paths: ["/sdcard/Download/uncertain.apk"],
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "ADB_TIMEOUT" });
    const recordsC = await storeC.list();
    expect(recordsC).toHaveLength(1);
    expect(recordsC[0]?.entries).toHaveLength(1);
    expect(recordsC[0]?.entries[0]).toMatchObject({
      type: "storage_trash",
      originalPath: "/sdcard/Download/uncertain.apk",
      uncertain: true,
    });

    // Case D: Non-zero mv exit that DID partially create destination is NOT treated as no-effect
    const storeD = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport: transportD } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/partial_dir": { kind: "dir" },
      },
      onShell: (cmd, nodes) => {
        if (cmd.includes("mv -n -T ")) {
          const mvMatch = /mv -n -T ('(?:[^']|'\\'')*') ('(?:[^']|'\\'')*')/.exec(cmd);
          const dst = unquotePosixArg(mvMatch?.[2] ?? "");
          // Simulate partial mv that created dst before failing with exitCode=1
          nodes.set(dst, { kind: "dir" });
          return { stdout: "", stderr: "mv: I/O error during cross-entry update\n", exitCode: 1, truncated: false };
        }
        return undefined;
      },
    });

    await expect(
      trashStorage(transportD, storeD, {
        paths: ["/sdcard/Download/partial_dir"],
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_STEP_FAILED" });
    const recordsD = await storeD.list();
    expect(recordsD).toHaveLength(1);
    expect(recordsD[0]?.entries[0]).toMatchObject({
      type: "storage_trash",
      originalPath: "/sdcard/Download/partial_dir",
      uncertain: true,
    });
  });

  it("rejects exitCode=null without PALMO_MOVED confirmation and guards TOCTOU destination races without overwriting", async () => {
    // 1. exitCode=null with empty stdout is NOT treated as success
    const storeNull = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport: nullTransport } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/a.pdf": { kind: "file", sizeBytes: 100 },
      },
      onShell: (cmd) => {
        if (cmd.includes("mv -n -T ")) {
          return { stdout: "", stderr: "", exitCode: null, truncated: false };
        }
        return undefined;
      },
    });
    await expect(
      moveStorage(nullTransport, storeNull, {
        from: "/sdcard/Download/a.pdf",
        to: "/sdcard/Download/b.pdf",
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_STEP_FAILED" });
    // Source still exists and dest still missing -> reconciled cleanly
    expect(await storeNull.list()).toEqual([]);

    // 2. Destination file appears in the race window before atomic mv -n -T -> PALMO_ERR_EXISTS_DST
    const storeRace = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport: raceTransport, nodes: raceNodes } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/a.pdf": { kind: "file", sizeBytes: 100 },
      },
      onShell: (cmd, nodes) => {
        if (cmd.includes("mv -n -T ")) {
          // Concurrent process creates destination file right before atomic mv -n -T executes
          nodes.set("/sdcard/Download/b.pdf", { kind: "file", sizeBytes: 999 });
        }
        return undefined;
      },
    });
    await expect(
      moveStorage(raceTransport, storeRace, {
        from: "/sdcard/Download/a.pdf",
        to: "/sdcard/Download/b.pdf",
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_TARGET_EXISTS" });
    // Existing concurrent file preserved untouched, source untouched, no bogus history left
    expect(raceNodes.get("/sdcard/Download/b.pdf")).toEqual({ kind: "file", sizeBytes: 999 });
    expect(raceNodes.has("/sdcard/Download/a.pdf")).toBe(true);
    expect(await storeRace.list()).toEqual([]);

    // 3. Directory-to-directory race: another process creates a directory at dest AFTER [ -e dst ]
    // and right BEFORE mv -n -T executes. Because -T forces exact destination (never moving src
    // inside dst/basename) and -n refuses overwrite, src stays in place, post-check emits
    // PALMO_ERR_EXISTS_DST, and neither directory is corrupted!
    const storeDirRace = new HistoryStore({ dataDir: createTempDataDir() });
    const {
      transport: dirRaceTransport,
      nodes: dirRaceNodes,
      commands: dirRaceCommands,
    } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Projects": { kind: "dir" },
        "/sdcard/Projects/Alpha": { kind: "dir" },
        "/sdcard/Projects/Alpha/notes.txt": { kind: "file", sizeBytes: 50 },
        "/sdcard/Archive": { kind: "dir" },
      },
      onShell: (cmd, nodes) => {
        if (cmd.includes("mv -n -T ")) {
          // Verify command uses Toybox-compatible exact-destination no-clobber (-n -T)
          expect(cmd).toContain("mv -n -T '/sdcard/Projects/Alpha' '/sdcard/Archive/Alpha'");
          // Simulate directory created AFTER [ -e dst ] check and BEFORE mv -n -T runs:
          // mv -n -T refuses to overwrite or nest into /sdcard/Archive/Alpha, leaves src in place,
          // and the shell post-check sees [ -e src ] && [ -e dst ] -> PALMO_ERR_EXISTS_DST (exit 4).
          nodes.set("/sdcard/Archive/Alpha", { kind: "dir" });
          nodes.set("/sdcard/Archive/Alpha/other.txt", { kind: "file", sizeBytes: 777 });
          return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
        }
        return undefined;
      },
    });
    await expect(
      moveStorage(dirRaceTransport, storeDirRace, {
        from: "/sdcard/Projects/Alpha",
        to: "/sdcard/Archive/Alpha",
        dryRun: false,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_TARGET_EXISTS" });
    expect(dirRaceCommands.some((c) => c.includes("mv -n -T "))).toBe(true);
    expect(dirRaceNodes.has("/sdcard/Projects/Alpha/notes.txt")).toBe(true);
    expect(dirRaceNodes.has("/sdcard/Archive/Alpha/other.txt")).toBe(true);
    expect(dirRaceNodes.has("/sdcard/Archive/Alpha/Alpha")).toBe(false);
    expect(await storeDirRace.list()).toEqual([]);
  });

  it("supports moveStorage dry-run/apply/undo, creates missing parent dirs, refuses overwrite, self-move, and descendant-move", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport, nodes } = createVirtualStorageTransport({
      initialNodes: {
        "/sdcard/Download": { kind: "dir" },
        "/sdcard/Download/report.pdf": { kind: "file", sizeBytes: 4096 },
        "/sdcard/Download/existing.pdf": { kind: "file", sizeBytes: 1024 },
        "/sdcard/Projects": { kind: "dir" },
      },
    });

    // Refuses self-move and descendant/ancestor move
    await expect(
      moveStorage(transport, store, {
        from: "/sdcard/Download/report.pdf",
        to: "/sdcard/Download/report.pdf",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_STORAGE_PATH" });

    await expect(
      moveStorage(transport, store, {
        from: "/sdcard/Projects",
        to: "/sdcard/Projects/Sub/Moved",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "INVALID_STORAGE_PATH" });

    // Refuses overwriting an existing destination
    await expect(
      moveStorage(transport, store, {
        from: "/sdcard/Download/report.pdf",
        to: "/sdcard/Download/existing.pdf",
        env: {},
      }),
    ).rejects.toMatchObject({ code: "STORAGE_TARGET_EXISTS" });

    // Dry-run by default
    const dryRes = await moveStorage(transport, store, {
      from: "/sdcard/Download/report.pdf",
      to: "/sdcard/Documents/2026/report.pdf",
      env: {},
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.moved).toBe(false);
    expect(dryRes.historyId).toBeNull();
    expect(nodes.has("/sdcard/Download/report.pdf")).toBe(true);
    expect(nodes.has("/sdcard/Documents/2026/report.pdf")).toBe(false);

    // Apply creates missing parent directory and saves storage_move history
    const applyRes = await moveStorage(transport, store, {
      from: "/sdcard/Download/report.pdf",
      to: "/sdcard/Documents/2026/report.pdf",
      dryRun: false,
      env: {},
    });
    expect(applyRes.dryRun).toBe(false);
    expect(applyRes.moved).toBe(true);
    expect(applyRes.historyId).not.toBeNull();
    expect(nodes.has("/sdcard/Download/report.pdf")).toBe(false);
    expect(nodes.has("/sdcard/Documents/2026/report.pdf")).toBe(true);

    // Undo moves cleanly back to original path
    const undoRes = await undoHistory(transport, store, applyRes.historyId!);
    expect(undoRes.revertedCount).toBe(1);
    expect(nodes.has("/sdcard/Download/report.pdf")).toBe(true);
    expect(nodes.has("/sdcard/Documents/2026/report.pdf")).toBe(false);
  });
});
