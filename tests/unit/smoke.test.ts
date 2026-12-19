import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { formatHelpText, getCliVersion, runCli } from "../../src/cli/index.js";
import { PalmoError } from "../../src/core/types.js";

function readExpectedVersion(): string {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    typeof parsed.version !== "string"
  ) {
    throw new Error("Expected package.json to define a string version.");
  }
  return parsed.version;
}

describe("PalmoError", () => {
  it("preserves envelope fields and serializes cleanly to JSON", () => {
    const error = new PalmoError({
      code: "ADB_UNAVAILABLE",
      message: "ADB server not reachable on 127.0.0.1:5037.",
      retryable: true,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PalmoError);
    expect(error.name).toBe("PalmoError");
    expect(error.code).toBe("ADB_UNAVAILABLE");
    expect(error.message).toBe("ADB server not reachable on 127.0.0.1:5037.");
    expect(error.retryable).toBe(true);
    expect(error.toJSON()).toEqual({
      code: "ADB_UNAVAILABLE",
      message: "ADB server not reachable on 127.0.0.1:5037.",
      retryable: true,
    });
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      code: "ADB_UNAVAILABLE",
      message: "ADB server not reachable on 127.0.0.1:5037.",
      retryable: true,
    });
  });

  it("supports non-retryable errors", () => {
    const error = new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Unknown flag.",
      retryable: false,
    });

    expect(error.retryable).toBe(false);
    expect(error.toJSON()).toEqual({
      code: "INVALID_ARGUMENTS",
      message: "Unknown flag.",
      retryable: false,
    });
  });
});

describe("CLI smoke", () => {
  const expectedVersion = readExpectedVersion();

  it("reads the package version from package.json", () => {
    expect(getCliVersion()).toBe(expectedVersion);
  });

  it("prints version for --version and -v", async () => {
    for (const flag of ["--version", "-v"]) {
      const result = await runCli([flag]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(`${expectedVersion}\n`);
      expect(result.stderr).toBe("");
    }
  });

  it("prints help for --help, -h, and empty arguments", async () => {
    const expectedHelp = formatHelpText(expectedVersion);

    for (const args of [["--help"], ["-h"], []]) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(expectedHelp);
      expect(result.stdout).toContain(`palmo v${expectedVersion}`);
      expect(result.stdout).toContain("--help");
      expect(result.stdout).toContain("--version");
      expect(result.stdout).toContain("devices");
      expect(result.stdout).toContain("info");
      expect(result.stdout).toContain("diag");
      expect(result.stdout).toContain("undo <id>");
      expect(result.stderr).toBe("");
    }
  });

  it("returns exitCode 1 and error output for unsupported arguments", async () => {
    const result = await runCli(["--unknown-flag"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("INVALID_ARGUMENTS");
    expect(result.stderr).toContain("--unknown-flag");
  });

  it("rejects extra arguments passed alongside --version", async () => {
    const result = await runCli(["--version", "extra"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("INVALID_ARGUMENTS");
  });
});
