import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import { PalmoError, type PalmoErrorEnvelope } from "../core/types.js";

const MAX_ERROR_MESSAGE_LENGTH = 500;
const UNEXPECTED_INTERNAL_ERROR_MESSAGE = "Unexpected internal error.";
const STACK_LINE_RE = /^\s*at\s+/;

function sanitizeErrorMessage(raw: string): string {
  const firstSafeLine = raw
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !STACK_LINE_RE.test(line));

  if (firstSafeLine === undefined || firstSafeLine.length === 0) {
    return UNEXPECTED_INTERNAL_ERROR_MESSAGE;
  }

  if (firstSafeLine.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${firstSafeLine.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  }

  return firstSafeLine;
}

function sanitizeEntries(value: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, sanitizeDetail(item)]),
  );
}

function sanitizeDetail(value: unknown): unknown {
  if (typeof value === "string") return value === "" ? "" : sanitizeErrorMessage(value);
  if (Array.isArray(value)) return value.map(sanitizeDetail);
  if (value && typeof value === "object") return sanitizeEntries(value);
  return value;
}

export function toPalmoErrorEnvelope(error: unknown): PalmoErrorEnvelope {
  if (!(error instanceof PalmoError)) {
    return {
      code: "INTERNAL_ERROR",
      message: UNEXPECTED_INTERNAL_ERROR_MESSAGE,
      retryable: false,
    };
  }

  const envelope = error.toJSON();
  const details = "details" in envelope ? envelope.details : undefined;
  return {
    ...envelope,
    message: sanitizeErrorMessage(envelope.message),
    ...(details && typeof details === "object"
      ? { details: sanitizeEntries(details) }
      : {}),
  };
}

export function formatMcpErrorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: toPalmoErrorEnvelope(error) }),
      },
    ],
  };
}

export function formatJsonResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

export function formatZodIssues(error: z.ZodError): string {
  const formatted = error.issues
    .slice(0, 5)
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "arguments";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");

  return formatted.length > 0 ? formatted : "Invalid tool arguments.";
}

export function invalidArgumentsError(message: string): PalmoError {
  return new PalmoError({
    code: "INVALID_ARGUMENTS",
    message,
    retryable: false,
  });
}

export function serverClosedError(): PalmoError {
  return new PalmoError({
    code: "SERVER_CLOSED",
    message: "Palmo MCP server has been closed.",
    retryable: false,
  });
}
