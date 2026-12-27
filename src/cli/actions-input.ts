import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, readlink, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { PalmoError } from "../core/types.js";

export const MAX_ACT_ACTIONS_BYTES = 64 * 1024;

export interface StdinLikeStream {
  readonly isTTY?: boolean;
  readonly readableEnded?: boolean;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "end", listener: () => void): unknown;
  off(event: "close", listener: () => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  pause(): unknown;
  resume(): unknown;
  destroy?: () => unknown;
}

export interface ActionsFileFsOps {
  readonly lstat: (targetPath: string, opts: { readonly bigint: true }) => Promise<BigIntStats>;
  readonly readlink: (targetPath: string) => Promise<string>;
  readonly open: (targetPath: string, flags: number) => Promise<Pick<FileHandle, "stat" | "read" | "close">>;
}

function decodeStrictUtf8(bytes: Uint8Array, sourceLabel: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UTF-8 encoding in ${sourceLabel}: ${detail}`,
      retryable: false,
    });
  }
}

export async function readStdinUtf8(
  maxBytes: number,
  stream: StdinLikeStream = process.stdin,
): Promise<string> {
  if (stream.isTTY === true) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--actions -" requires piped or redirected stdin (stdin is a TTY).',
      retryable: false,
    });
  }
  if (stream.readableEnded === true) {
    return "";
  }

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
    };

    const fail = (error: PalmoError, destroyStream: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      chunks.length = 0;
      stream.pause();
      if (destroyStream && typeof stream.destroy === "function") {
        stream.destroy();
      }
      rejectPromise(error);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const chunkBytes =
        typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
      if (totalBytes + chunkBytes > maxBytes) {
        fail(
          new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Actions payload from stdin exceeds the ${maxBytes}-byte limit.`,
            retryable: false,
          }),
          true,
        );
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        resolvePromise(
          decodeStrictUtf8(Buffer.concat(chunks, totalBytes), '"--actions -" (stdin)'),
        );
      } catch (error) {
        rejectPromise(error);
      }
    };

    const onClose = (): void => {
      if (settled) {
        return;
      }
      fail(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: "Actions stdin stream closed before reaching end of input.",
          retryable: false,
        }),
        false,
      );
    };

    const onError = (error: Error): void => {
      fail(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Failed to read actions JSON from stdin: ${error.message}`,
          retryable: false,
        }),
        true,
      );
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onClose);
    stream.on("error", onError);
    stream.resume();
  });
}

const DEFAULT_ACTIONS_FILE_FS_OPS: ActionsFileFsOps = {
  lstat: (targetPath, opts) => lstat(targetPath, opts),
  readlink: (targetPath) => readlink(targetPath),
  open: (targetPath, flags) => open(targetPath, flags),
};

const DARWIN_SYSTEM_ROOT_SYMLINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

interface AncestorIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly allowDarwinSystemLink: boolean;
}

async function isAllowedDarwinSystemSymlink(
  ancestorPath: string,
  fsOps: ActionsFileFsOps,
): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = DARWIN_SYSTEM_ROOT_SYMLINKS[ancestorPath];
  if (expectedTarget === undefined) {
    return false;
  }
  try {
    const actualTarget = await fsOps.readlink(ancestorPath);
    return actualTarget === expectedTarget || actualTarget === `/${expectedTarget}`;
  } catch {
    return false;
  }
}

async function assertNoSymlinkAncestors(
  resolvedPath: string,
  fsOps: ActionsFileFsOps,
): Promise<readonly AncestorIdentity[]> {
  const ancestors: string[] = [];
  let current = dirname(resolvedPath);
  while (true) {
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    ancestors.push(current);
    current = parent;
  }
  ancestors.reverse();

  const identities: AncestorIdentity[] = [];
  for (const ancestorPath of ancestors) {
    let stats: BigIntStats;
    try {
      stats = await fsOps.lstat(ancestorPath, { bigint: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Cannot inspect actions file ancestor "${ancestorPath}": ${detail}`,
        retryable: false,
      });
    }

    if (stats.isSymbolicLink()) {
      const allowedDarwin = await isAllowedDarwinSystemSymlink(ancestorPath, fsOps);
      if (!allowedDarwin) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Refusing to read "--actions-file" through symlink ancestor "${ancestorPath}".`,
          retryable: false,
        });
      }
      if (stats.ino === 0n) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Cannot verify identity of actions file ancestor "${ancestorPath}".`,
          retryable: false,
        });
      }
      identities.push({
        path: ancestorPath,
        dev: stats.dev,
        ino: stats.ino,
        allowDarwinSystemLink: true,
      });
      continue;
    }

    if (!stats.isDirectory()) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file ancestor is not a directory: "${ancestorPath}".`,
        retryable: false,
      });
    }

    if (stats.ino === 0n) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Cannot verify identity of actions file ancestor "${ancestorPath}".`,
        retryable: false,
      });
    }

    identities.push({
      path: ancestorPath,
      dev: stats.dev,
      ino: stats.ino,
      allowDarwinSystemLink: false,
    });
  }

  return identities;
}

export async function readActionsFileUtf8(
  filePath: string,
  maxBytes: number,
  fsOps: ActionsFileFsOps = DEFAULT_ACTIONS_FILE_FS_OPS,
): Promise<string> {
  if (filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--actions-file" requires a valid file path without NUL bytes.',
      retryable: false,
    });
  }

  const resolvedPath = resolve(filePath);
  const ancestorIdentities = await assertNoSymlinkAncestors(resolvedPath, fsOps);

  let linkStats: BigIntStats;
  try {
    linkStats = await fsOps.lstat(resolvedPath, { bigint: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Cannot read actions file "${resolvedPath}": ${detail}`,
      retryable: false,
    });
  }

  if (linkStats.isSymbolicLink()) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Refusing to read symlink for "--actions-file": "${resolvedPath}".`,
      retryable: false,
    });
  }

  if (!linkStats.isFile()) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Actions file path is not a regular file: "${resolvedPath}".`,
      retryable: false,
    });
  }

  if (linkStats.ino === 0n) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Cannot verify file identity for actions file "${resolvedPath}".`,
      retryable: false,
    });
  }

  const maxBytesBigInt = BigInt(maxBytes);
  if (linkStats.size > maxBytesBigInt) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Actions file "${resolvedPath}" exceeds the ${maxBytes}-byte limit.`,
      retryable: false,
    });
  }

  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const nonBlockFlag =
    typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  let handle: Pick<FileHandle, "stat" | "read" | "close"> | undefined;
  let primaryError: unknown;
  let contentResult: string | undefined;

  try {
    handle = await fsOps.open(resolvedPath, fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag);
    const fileStats = await handle.stat({ bigint: true });
    if (!fileStats.isFile()) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file path is not a regular file: "${resolvedPath}".`,
        retryable: false,
      });
    }
    if (
      fileStats.ino === 0n ||
      fileStats.ino !== linkStats.ino ||
      fileStats.dev !== linkStats.dev
    ) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" changed or has unverifiable identity while opening.`,
        retryable: false,
      });
    }
    if (fileStats.size > maxBytesBigInt) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" exceeds the ${maxBytes}-byte limit.`,
        retryable: false,
      });
    }

    // Re-verify ancestors after open to catch intermediate directory swap races.
    for (const expected of ancestorIdentities) {
      const currentAncestorStats = await fsOps.lstat(expected.path, { bigint: true });
      if (
        (!expected.allowDarwinSystemLink &&
          (currentAncestorStats.isSymbolicLink() || !currentAncestorStats.isDirectory())) ||
        currentAncestorStats.ino === 0n ||
        currentAncestorStats.ino !== expected.ino ||
        currentAncestorStats.dev !== expected.dev
      ) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Actions file ancestor "${expected.path}" changed while opening.`,
          retryable: false,
        });
      }
    }

    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalBytes = 0;
    while (totalBytes < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytes,
        buffer.length - totalBytes,
        null,
      );
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
    }

    if (totalBytes > maxBytes) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" exceeds the ${maxBytes}-byte limit.`,
        retryable: false,
      });
    }

    const content = decodeStrictUtf8(
      buffer.subarray(0, totalBytes),
      `actions file "${resolvedPath}"`,
    );
    if (content.trim().length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" is empty.`,
        retryable: false,
      });
    }

    contentResult = content;
  } catch (error) {
    primaryError =
      error instanceof PalmoError
        ? error
        : new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Cannot read actions file "${resolvedPath}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            retryable: false,
          });
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (closeError) {
        if (primaryError === undefined) {
          const detail = closeError instanceof Error ? closeError.message : String(closeError);
          primaryError = new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Failed to close actions file "${resolvedPath}": ${detail}`,
            retryable: false,
          });
        }
      }
    }
  }

  if (primaryError !== undefined) {
    throw primaryError;
  }
  return contentResult ?? "";
}
