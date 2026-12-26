import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMcp, printConfig } from "../../src/core/mcp-install/installer.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "palmo-install-"));
  file = join(dir, "config");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it.each(["antigravity", "claude", "cursor", "codex"] as const)("prints %s read-only and installs idempotently", async client => {
  const snippet = printConfig(client);
  expect(snippet).toContain("@thursc/palmo");
  expect(await readdir(dir)).toEqual([]);
  const original = client === "codex"
    ? 'model = "x"\n[mcp_servers.palmo]\ncommand = "old"\nargs = [\n  "old",\n]\nenabled = true\n[mcp_servers.other]\ncommand = "other"\n'
    : '{"model":"x","mcpServers":{"palmo":{"enabled":true},"other":{"command":"other"}}}';
  await writeFile(file, original);
  const result = await installMcp(client, file);
  expect(await readFile(result.backup!, "utf8")).toBe(original);
  const updated = await readFile(file, "utf8");
  if (client === "codex") {
    expect(updated).toBe('model = "x"\n' + snippet + '\nenabled = true\n[mcp_servers.other]\ncommand = "other"\n');
  } else {
    expect(JSON.parse(updated)).toEqual({ model: "x", mcpServers: {
      palmo: { ...JSON.parse(snippet).mcpServers.palmo, enabled: true }, other: { command: "other" },
    } });
  }
  expect((await installMcp(client, file)).changed).toBe(false);
  expect(await readdir(dir)).toHaveLength(2);
});

it("rejects malformed configurations and control characters before writing", async () => {
  for (const bad of ["{", "null", '{"mcpServers":[]}']) {
    await writeFile(file, bad);
    await expect(installMcp("cursor", file)).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
    expect(await readFile(file, "utf8")).toBe(bad);
  }
  for (const char of ["\n", "\0"]) await expect(installMcp("cursor", file + char)).rejects.toThrow("Invalid configuration path");
  expect(await readdir(dir)).toEqual(["config"]);
});

it("refuses symlinks at target and backup", async () => {
  const target = join(dir, "target");
  await writeFile(target, "{}");
  await symlink(dir, file, "junction");
  await expect(installMcp("claude", file)).rejects.toThrow("symlink");
  vi.spyOn(Date, "now").mockReturnValue(123);
  await symlink(dir, target + ".bak.123", "junction");
  await expect(installMcp("claude", target)).rejects.toThrow("symlink");
  expect(await readFile(target, "utf8")).toBe("{}");
});

it.each([
  '[mcp_servers]\npalmo = { command = "x", args = [] }',
  '[mcp_servers]\npalmo.command = "x"',
  '["mcp_servers"]\n"palmo".command = "x"',
  "['mcp_servers']\n'palmo' = {}",
  '"mcp_servers".palmo.command = "x"',
  '"mcp_servers" = { other = { command = "x" } }',
  'model = \n{{{',
  'model = "x"\n{{{',
  'tools = [\n  "one",\n',
])("rejects ambiguous or malformed TOML without backups: %s", async source => {
  await writeFile(file, source);
  await expect(installMcp("codex", file)).rejects.toThrow("Ambiguous");
  expect(await readFile(file, "utf8")).toBe(source);
  expect(await readdir(dir)).toEqual(["config"]);
});

it("preserves unrelated Codex tables and rejects ambiguous input unchanged", async () => {
  const before = '[mcp_servers."pal mo"]\ncommand = "other"\n';
  await writeFile(file, before);
  await installMcp("codex", file);
  expect(await readFile(file, "utf8")).toBe(before + printConfig("codex") + "\n");
  const duplicate = printConfig("codex") + "\n" + printConfig("codex");
  await writeFile(file, duplicate);
  await expect(installMcp("codex", file)).rejects.toThrow("Ambiguous");
  expect(await readFile(file, "utf8")).toBe(duplicate);
});
