import type { ShellExecResult } from "../../src/core/adb/transport.js";

export async function mockGuardShell(
  command: string,
  handle: (cmd: string) => ShellExecResult | Promise<ShellExecResult>,
): Promise<ShellExecResult> {
  const nonce = /__PALMO_ACT_RC_([0-9a-f]{16})=/.exec(command)?.[1];
  if (!nonce) return handle(command);
  const activity = await handle("dumpsys activity activities");
  const window = await handle("dumpsys window windows");
  return {
    stdout: activity.stdout + "\n__PALMO_ACT_RC_" + nonce + "=" + activity.exitCode + "__\n" +
      window.stdout + "\n__PALMO_WIN_RC_" + nonce + "=" + window.exitCode + "__\n",
    stderr: activity.stderr + window.stderr,
    exitCode: 0,
    truncated: activity.truncated || window.truncated,
  };
}

export function withGuardDumps(handle: (cmd: string) => Promise<ShellExecResult>) {
  return (_serial: string, command: string | readonly string[]) =>
    mockGuardShell(typeof command === "string" ? command : command.join(" "), handle);
}
