import type { AdbTransport, AdbDeviceSummary } from "../adb/transport.js";
import { resolveScrcpyServerPath } from "../ui/scrcpy.js";
import { resolveUiDaemonDexPath, verifyUiDaemonDex } from "../ui/ui-daemon.js";

export interface DoctorOptions {
  readonly transport: Pick<AdbTransport, "listDevices">;
  readonly nodeVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly dataDir?: string;
  readonly resolveScrcpy?: typeof resolveScrcpyServerPath;
  readonly resolveDex?: typeof resolveUiDaemonDexPath;
  readonly verifyDex?: typeof verifyUiDaemonDex;
}

interface Check {
  status: "ok" | "fail" | "blocked" | "missing" | "unverified" | "error";
  message: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runDoctor(options: DoctorOptions) {
  const nextSteps: string[] = [];
  const version = options.nodeVersion ?? process.versions.node;
  const node: Check = { status: Number(version.replace(/^v/, "").split(".")[0]) >= 24 ? "ok" : "fail", message: version };
  if (node.status !== "ok") nextSteps.push("Install Node.js 24 LTS or newer.");

  let list: readonly AdbDeviceSummary[] = [];
  let adb: Check;
  try {
    list = await options.transport.listDevices();
    adb = { status: "ok", message: "ADB reachable at 127.0.0.1:5037" };
  } catch (error) {
    adb = { status: "blocked", message: "ADB unavailable. Run adb start-server. " + describe(error) };
    nextSteps.push("Check Android platform-tools and run adb start-server.");
  }
  const authorized = list.some(device => device.state === "device");
  const devices = {
    status: authorized ? "ok" : "blocked",
    message: adb.status !== "ok" ? "ADB unavailable" :
      list.map(device => device.serial + " (" + device.state + ")").join(", ") || "No devices connected",
    list,
  };
  if (adb.status === "ok" && !authorized) {
    nextSteps.push(list.some(device => device.state === "unauthorized")
      ? "Unlock the device and authorize USB debugging."
      : "Connect or reconnect a device with USB debugging enabled and run adb devices.");
  }

  let scrcpy: Check;
  try {
    const path = await (options.resolveScrcpy ?? resolveScrcpyServerPath)(options);
    scrcpy = path ? { status: "ok", message: path } : { status: "missing", message: "scrcpy-server missing" };
  } catch (error) {
    scrcpy = { status: "error", message: describe(error) };
  }
  if (scrcpy.status !== "ok") nextSteps.push("Check PALMO_SCRCPY_SERVER_PATH or run palmo scrcpy sync.");

  let uiDaemon: Check;
  try {
    const path = await (options.resolveDex ?? resolveUiDaemonDexPath)(options);
    if (!path) {
      uiDaemon = { status: "missing", message: "palmo-ui-daemon.dex missing" };
    } else {
      const dex = await (options.verifyDex ?? verifyUiDaemonDex)(path, options);
      uiDaemon = dex.expectedSha256 === null
        ? { status: "unverified", message: path + " has no trusted SHA-256" }
        : { status: "ok", message: path + " SHA-256 verified" };
    }
  } catch (error) {
    uiDaemon = { status: "error", message: describe(error) };
  }
  if (uiDaemon.status !== "ok") nextSteps.push("Rebuild with android-helper/build-dex.ps1 and check PALMO_UI_DAEMON_PATH and PALMO_UI_DAEMON_SHA256.");
  const verdict: "blocked" | "degraded" | "ready" = node.status !== "ok" || !authorized
    ? "blocked" : scrcpy.status !== "ok" || uiDaemon.status !== "ok" ? "degraded" : "ready";
  return { verdict, checks: { node, adb, devices, scrcpy, uiDaemon }, nextSteps };
}
