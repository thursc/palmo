import { AdbServerClient } from "@yume-chan/adb";
import { PalmoError } from "../../types.js";

export function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  if ("code" in error && typeof error.code === "string") {
    return error.code;
  }

  return undefined;
}

function collectNestedErrors(error: unknown): unknown[] {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();
  const collected: unknown[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);
    collected.push(current);

    if (typeof current === "object") {
      if ("cause" in current && current.cause !== undefined) {
        queue.push(current.cause);
      }
      if ("errors" in current && Array.isArray(current.errors)) {
        for (const nested of current.errors) {
          queue.push(nested);
        }
      }
    }
  }

  return collected;
}

export function isConnectionRefusedError(error: unknown): boolean {
  for (const candidate of collectNestedErrors(error)) {
    if (getErrorCode(candidate) === "ECONNREFUSED") {
      return true;
    }
  }
  return false;
}

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ENETUNREACH",
]);

export function isServerUnavailableError(error: unknown): boolean {
  for (const candidate of collectNestedErrors(error)) {
    if (candidate instanceof AdbServerClient.NetworkError) {
      return true;
    }
    const code = getErrorCode(candidate);
    if (code !== undefined && NETWORK_ERROR_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

export function mapAdbError(error: unknown, host: string, port: number, serial?: string): PalmoError {
  if (error instanceof PalmoError) {
    return error;
  }

  if (error instanceof AdbServerClient.UnauthorizedError) {
    return new PalmoError({
      code: "DEVICE_UNAUTHORIZED",
      message:
        serial !== undefined
          ? `Device "${serial}" is unauthorized. Accept the USB debugging prompt on the device.`
          : "Android device is unauthorized. Accept the USB debugging prompt on the device.",
      retryable: true,
    });
  }

  if (isServerUnavailableError(error)) {
    const detail = error instanceof Error ? error.message : String(error);
    return new PalmoError({
      code: "ADB_UNAVAILABLE",
      message: `ADB server unavailable at ${host}:${port}: ${detail}`,
      retryable: true,
    });
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const lower = rawMessage.toLowerCase();

  if (lower.includes("unauthorized")) {
    return new PalmoError({
      code: "DEVICE_UNAUTHORIZED",
      message:
        serial !== undefined
          ? `Device "${serial}" is unauthorized. Accept the USB debugging prompt on the device.`
          : rawMessage,
      retryable: true,
    });
  }

  if (lower.includes("device offline") || lower.includes("offline")) {
    return new PalmoError({
      code: "DEVICE_OFFLINE",
      message: serial !== undefined ? `Device "${serial}" is offline.` : rawMessage,
      retryable: true,
    });
  }

  if (lower.includes("not found")) {
    return new PalmoError({
      code: "DEVICE_NOT_FOUND",
      message:
        serial !== undefined ? `Android device "${serial}" was not found.` : rawMessage,
      retryable: false,
    });
  }

  return new PalmoError({
    code: "ADB_COMMAND_FAILED",
    message: rawMessage,
    retryable: false,
  });
}
