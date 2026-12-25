import { readFileSync } from "node:fs";

import { PalmoError } from "./types.js";

let cachedPackageVersion: string | undefined;

export function getPackageVersion(): string {
  if (cachedPackageVersion !== undefined) {
    return cachedPackageVersion;
  }

  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    typeof parsed.version !== "string" ||
    parsed.version.length === 0
  ) {
    throw new PalmoError({
      code: "INVALID_PACKAGE_METADATA",
      message: "Could not read a valid version from package.json.",
      retryable: false,
    });
  }

  cachedPackageVersion = parsed.version;
  return cachedPackageVersion;
}
