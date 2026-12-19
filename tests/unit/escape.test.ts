import { describe, expect, it } from "vitest";

import {
  buildShellCommand,
  escapePosixArg,
  validatePackageName,
  validateSafeHttpUrl,
  validateSettingKey,
  validateSettingNamespace,
} from "../../src/core/adb/escape.js";
import { PalmoError } from "../../src/core/types.js";

function expectPalmoErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.fail(`Expected PalmoError with code "${code}"`);
  } catch (error) {
    expect(error).toBeInstanceOf(PalmoError);
    if (error instanceof PalmoError) {
      expect(error.code).toBe(code);
      expect(error.retryable).toBe(false);
    }
  }
}

describe("validatePackageName", () => {
  it("accepts valid Android package names", () => {
    for (const pkg of [
      "com.android.chrome",
      "com.sec.android.app.sbrowser",
      "com.miui.gallery",
      "org.mozilla.fenix_beta2",
      "a.b",
    ]) {
      expect(validatePackageName(pkg)).toBe(pkg);
    }
  });

  it("rejects malformed or injection-prone package names", () => {
    const invalid = [
      "",
      "android",
      ".com.example",
      "com.example.",
      "com..example",
      "com.123.app",
      "com.foo-bar.app",
      "com.example.app; id",
      "com.example.app\nrm -rf /",
      "com.example.app\0",
      "com.example.app $(whoami)",
      `com.${"a".repeat(255)}`,
    ];

    for (const pkg of invalid) {
      expectPalmoErrorCode(() => validatePackageName(pkg), "INVALID_PACKAGE_NAME");
    }
  });
});

describe("validateSettingNamespace", () => {
  it("accepts system, secure, and global", () => {
    expect(validateSettingNamespace("system")).toBe("system");
    expect(validateSettingNamespace("secure")).toBe("secure");
    expect(validateSettingNamespace("global")).toBe("global");
  });

  it("rejects unknown namespaces", () => {
    for (const ns of ["", "Global", "SYSTEM", "local", "global; id", "default"]) {
      expectPalmoErrorCode(() => validateSettingNamespace(ns), "INVALID_SETTING_NAMESPACE");
    }
  });
});

describe("validateSettingKey", () => {
  it("accepts valid Android setting keys", () => {
    for (const key of [
      "stay_on_while_plugged_in",
      "window_animation_scale",
      "ambient.display.enabled",
      "device-provisioned",
      "a",
    ]) {
      expect(validateSettingKey(key)).toBe(key);
    }
  });

  it("rejects option injection, metacharacters, and invalid keys", () => {
    for (const key of [
      "",
      "--user",
      "-f",
      "123key",
      ".hidden",
      "key with spaces",
      "wifi_on;reboot",
      "wifi_on$(id)",
      "wifi_on\n",
      "wifi_on\0",
      "a".repeat(129),
    ]) {
      expectPalmoErrorCode(() => validateSettingKey(key), "INVALID_SETTING_KEY");
    }
  });
});

describe("validateSafeHttpUrl", () => {
  it("accepts safe http and https URLs", () => {
    expect(validateSafeHttpUrl("https://example.com/status?ok=1#top")).toBe(
      "https://example.com/status?ok=1#top",
    );
    expect(validateSafeHttpUrl("http://192.168.1.50:8080/app")).toBe(
      "http://192.168.1.50:8080/app",
    );
    expect(validateSafeHttpUrl("HTTPS://Example.COM/Path")).toBe(
      "https://example.com/Path",
    );
  });

  it("blocks dangerous schemes, USSD codes, control characters, and whitespace", () => {
    const blocked = [
      "",
      "tel:123456",
      "tel:*#06#",
      "sms:+15551234567",
      "smsto:+15551234567",
      "mms:+15551234567",
      "ussd:*#06#",
      "*#06#",
      "*#*#4636#*#*",
      "file:///etc/hosts",
      "content://settings/secure",
      "intent://scan/#Intent;scheme=zxing;end",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "http:example.com",
      "http:///etc/passwd",
      "http://\\evil.com",
      "https://example.com/a b",
      "https://example.com/\nfoo",
      "https://example.com/\rfoo",
      "https://example.com/\tfoo",
      "https://example.com/\0foo",
      "https://example.com/\u2028foo",
      "  https://example.com  ",
      `https://example.com/${"a".repeat(4096)}`,
    ];

    for (const url of blocked) {
      expectPalmoErrorCode(() => validateSafeHttpUrl(url), "UNSAFE_URL");
    }
  });
});

describe("escapePosixArg and buildShellCommand", () => {
  it("single-quotes arguments and escapes embedded single quotes", () => {
    expect(escapePosixArg("")).toBe("''");
    expect(escapePosixArg("simple")).toBe("'simple'");
    expect(escapePosixArg("a'b")).toBe("'a'\\''b'");
    expect(escapePosixArg("'quoted'")).toBe("''\\''quoted'\\'''");
  });

  it("neutralizes shell metacharacters safely inside single quotes", () => {
    const payload = "$(whoami); rm -rf / | `id` $HOME \"double\" \\ \n * ?";
    expect(escapePosixArg(payload)).toBe(`'${payload}'`);
  });

  it("rejects NUL bytes in escapePosixArg", () => {
    expectPalmoErrorCode(() => escapePosixArg("abc\0def"), "INVALID_SHELL_ARGUMENT");
  });

  it("builds safely quoted shell command strings from argv", () => {
    expect(buildShellCommand(["settings", "put", "global", "foo", "a'b; id"])).toBe(
      "'settings' 'put' 'global' 'foo' 'a'\\''b; id'",
    );
  });

  it("rejects empty argv or blank executable in buildShellCommand", () => {
    expectPalmoErrorCode(() => buildShellCommand([]), "INVALID_SHELL_COMMAND");
    expectPalmoErrorCode(() => buildShellCommand(["   "]), "INVALID_SHELL_COMMAND");
    expectPalmoErrorCode(() => buildShellCommand(["echo", "bad\0arg"]), "INVALID_SHELL_ARGUMENT");
  });
});
