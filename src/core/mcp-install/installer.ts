import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PalmoError } from "../types.js";

const paths = {
  antigravity: ".gemini/antigravity/mcp_config.json",
  claude: ".claude.json",
  codex: ".codex/config.toml",
  cursor: ".cursor/mcp.json",
};
export type McpClient = keyof typeof paths;

function invalid(message: string): never {
  throw new PalmoError({ code: "INVALID_ARGUMENTS", message, retryable: false });
}

export function parseClient(value: string): McpClient {
  if (value === "antigravity" || value === "claude" || value === "codex" || value === "cursor") return value;
  invalid("Expected antigravity, claude, codex or cursor.");
}

const server = { command: "npx", args: ["-y", "@thursc/palmo", "mcp"] };
const table = "[mcp_servers.palmo]";
const fields = ["command = " + JSON.stringify(server.command), "args = " + JSON.stringify(server.args)];

export function printConfig(client: McpClient): string {
  return client === "codex" ? [table, ...fields].join("\n")
    : JSON.stringify({ mcpServers: { palmo: server } }, null, 2);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeJson(source: string): string {
  let root: unknown;
  try {
    root = JSON.parse(source);
  } catch {
    invalid("Invalid JSON configuration. Fix the file before installing.");
  }
  if (!isObject(root)) invalid("Expected a JSON object.");
  const servers = root.mcpServers === undefined ? {} : root.mcpServers;
  if (!isObject(servers)) invalid("Expected an mcpServers object.");
  if (servers.palmo !== undefined && !isObject(servers.palmo)) invalid("Expected a palmo object.");
  if (servers.palmo && ("url" in servers.palmo || "serverUrl" in servers.palmo ||
      ("type" in servers.palmo && servers.palmo.type !== "stdio"))) {
    invalid("Existing palmo server uses a different transport.");
  }
  const palmo = { ...servers.palmo, ...server };
  return JSON.stringify({ ...root, mcpServers: { ...servers, palmo } }, null, 2) + "\n";
}

const tomlKey = /(?:[\w-]+|"[^"\\]*"|'[^']*')/.source;
const assignmentPattern = new RegExp(String.raw`^\s*${tomlKey}(?:\s*\.\s*${tomlKey})*\s*=\s*([^\s#].*)$`);
const arrayItem = /(?:"(?:[^"\\]|\\.)*"|'[^']*'|true|false|[+-]?\d+)/.source;
const arrayLine = new RegExp(String.raw`^\s*${arrayItem}(?:\s*,\s*${arrayItem})*\s*,?\s*(?:#.*)?$`);

// Edit only simple command/args assignments. Never guess boundaries inside multiline strings.
function mergeToml(source: string): string {
  const unsupported = () => invalid("Ambiguous Codex TOML. Merge --print-config codex manually.");
  if (/"""|'''/.test(source)) unsupported();
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  let inServers = false;
  let inArray = false;
  for (const [i, line] of lines.entries()) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (inArray) {
      if (/^\s*\]\s*(#.*)?$/.test(line)) inArray = false;
      else if (!arrayLine.test(line)) unsupported();
      continue;
    }
    const header = /^\s*\[(.+?)\]\s*(?:#.*)?$/.exec(line);
    if (!header) {
      if (/^\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*[.=]/.test(line)) unsupported();
      if (inServers && /^\s*(?:palmo|"palmo"|'palmo')\s*[.=]/.test(line)) unsupported();
      const assignment = assignmentPattern.exec(line);
      if (!assignment) return unsupported();
      const value = assignment[1]!;
      if (value.startsWith("[")) {
        inArray = /^\[\s*(#.*)?$/.test(value);
        if (!inArray && !/^\[.*\]\s*(#.*)?$/.test(value)) unsupported();
      }
      continue;
    }
    if (start >= 0 && end === lines.length) end = i;
    const name = header[1]!.trim();
    inServers = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')$/.test(name);
    if (/^\[\s*["']?mcp_servers["']?\s*\]$/.test(name)) unsupported();
    if (/^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:palmo|"palmo"|'palmo')$/.test(name)) {
      if (start >= 0) unsupported();
      start = i;
    } else if (/^\[\s*["']?mcp_servers["']?\s*\.\s*["']?palmo["']?\s*\]$/.test(name)) unsupported();
  }
  if (inArray) unsupported();
  if (start < 0) return source + (source && !source.endsWith("\n") ? eol : "") + [table, ...fields, ""].join(eol);
  const seen = new Set<string>();
  for (let i = start + 1; i < end; i++) {
    const line = lines[i]!;
    if (/^\s*(#|$)/.test(line)) continue;
    const match = /^\s*([\w-]+)\s*=\s*(.*)$/.exec(line);
    if (!match || match[1] === "url") return unsupported();
    const key = match[1]!;
    if (key !== "command" && key !== "args") continue;
    if (seen.has(key)) unsupported();
    seen.add(key);
    const value = match[2]!;
    if (key === "args" && !/^\[.*\]\s*(#.*)?$/.test(value)) {
      if (!/^\[\s*(#.*)?$/.test(value)) unsupported();
      let close = i + 1;
      while (close < end && !/^\s*\]\s*(#.*)?$/.test(lines[close]!)) {
        if (!/^\s*(?:(?:"(?:[^"\\]|\\.)*"|'[^']*')\s*,?\s*)*(?:#.*)?$/.test(lines[close]!)) unsupported();
        close++;
      }
      if (close === end) unsupported();
      lines.splice(i + 1, close - i);
      end -= close - i;
    }
    lines[i] = fields[key === "command" ? 0 : 1]!;
  }
  lines.splice(start + 1, 0, ...fields.filter(field => !seen.has(field.split(" ")[0]!)));
  return lines.join(eol);
}

async function regularFile(path: string) {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile()) invalid("Refusing symlink or non-regular file: " + path);
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function publish(path: string, content: string, backup: boolean) {
  const temp = path + ".tmp." + randomUUID();
  const handle = await open(temp, "wx", 0o600);
  let renamed = false;
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (backup) await link(temp, path); // Exclusive publication, including against dangling links.
    else {
      await rename(temp, path);
      renamed = true;
    }
  } finally {
    if (!renamed) await unlink(temp);
  }
}

export async function installMcp(client: McpClient, configPath = join(homedir(), paths[client])) {
  if (!configPath.trim() || /\p{Cc}/u.test(configPath)) invalid("Invalid configuration path.");
  const path = resolve(configPath);
  const stat = await regularFile(path);
  const old = stat ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path)) : undefined;
  const source = old?.replace(/^\uFEFF/, "");
  const content = client === "codex" ? mergeToml(source ?? "") : mergeJson(source ?? "{}");
  if (old === content) return { client, path, changed: false };
  await mkdir(dirname(path), { recursive: true });
  const backup = path + ".bak." + Date.now();
  if (old !== undefined) {
    if (await regularFile(backup)) invalid("Backup already exists.");
    await publish(backup, old, true);
  }
  const current = await regularFile(path);
  if (stat?.ino !== current?.ino || stat?.mtimeMs !== current?.mtimeMs) invalid("Configuration changed during installation.");
  await publish(path, content, false);
  return { client, path, changed: true, ...(old !== undefined ? { backup } : {}) };
}
