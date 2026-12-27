import type { AdbServerClient } from "@yume-chan/adb";
import { PalmoError } from "../../types.js";
import type { AdbDeviceState, AdbDeviceSummary, AdbTransport } from "./types.js";

export function parseGetPropOutput(output: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = output.replaceAll("\r\n", "\n").split("\n");
  let currentKey: string | null = null;
  let currentValueLines: string[] = [];

  for (const line of lines) {
    if (currentKey !== null) {
      if (line.endsWith("]")) {
        currentValueLines.push(line.slice(0, -1));
        result[currentKey] = currentValueLines.join("\n").trim();
        currentKey = null;
        currentValueLines = [];
      } else {
        currentValueLines.push(line);
      }
      continue;
    }

    const match = /^\[([^\]]+)\]: \[(.*)$/.exec(line);
    if (!match) {
      continue;
    }

    const key = match[1];
    const rest = match[2];
    if (key === undefined || rest === undefined) {
      continue;
    }

    if (rest.endsWith("]")) {
      result[key] = rest.slice(0, -1).trim();
    } else {
      currentKey = key;
      currentValueLines = [rest];
    }
  }

  return result;
}

export function resolveDefaultDeviceSerial(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env.PALMO_DEVICE;
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatAmbiguousDeviceEntry(device: AdbDeviceSummary): string {
  const model = device.model?.trim();
  return model !== undefined && model.length > 0
    ? `${device.serial} (${device.state}, model=${model})`
    : `${device.serial} (${device.state})`;
}

export async function resolveDevice(
  transport: AdbTransport,
  requestedSerial?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AdbDeviceSummary> {
  const normalizedSerial = requestedSerial?.trim();
  if (requestedSerial !== undefined && (normalizedSerial === undefined || normalizedSerial.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Device serial cannot be empty.",
      retryable: false,
    });
  }

  const effectiveSerial = normalizedSerial ?? resolveDefaultDeviceSerial(env);
  const devices = await transport.listDevices();

  if (effectiveSerial !== undefined) {
    const matched = devices.find((device) => device.serial === effectiveSerial);
    if (!matched) {
      throw new PalmoError({
        code: "DEVICE_NOT_FOUND",
        message: `Android device "${effectiveSerial}" was not found.`,
        retryable: false,
      });
    }
    return ensureDeviceReady(matched);
  }

  if (devices.length === 0) {
    throw new PalmoError({
      code: "NO_DEVICE",
      message: "No Android devices connected.",
      retryable: true,
    });
  }

  if (devices.length > 1) {
    const listed = devices.map(formatAmbiguousDeviceEntry).join(", ");
    throw new PalmoError({
      code: "AMBIGUOUS_DEVICE",
      message: `Multiple Android devices connected: ${listed}. Specify one via device (MCP), --device <serial> (CLI), or PALMO_DEVICE.`,
      retryable: false,
    });
  }

  const single = devices[0];
  if (single === undefined) {
    throw new PalmoError({
      code: "NO_DEVICE",
      message: "No Android devices connected.",
      retryable: true,
    });
  }

  return ensureDeviceReady(single);
}

function ensureDeviceReady(device: AdbDeviceSummary): AdbDeviceSummary {
  if (device.state === "unauthorized") {
    throw new PalmoError({
      code: "DEVICE_UNAUTHORIZED",
      message: `Device "${device.serial}" is unauthorized. Accept the USB debugging prompt on the device.`,
      retryable: true,
    });
  }

  if (device.state === "offline") {
    throw new PalmoError({
      code: "DEVICE_OFFLINE",
      message: `Device "${device.serial}" is offline.`,
      retryable: true,
    });
  }

  return device;
}

export function toDeviceSummary(device: AdbServerClient.Device): AdbDeviceSummary {
  const summary: {
    serial: string;
    state: AdbDeviceState;
    product?: string;
    model?: string;
    device?: string;
    transportId?: string;
  } = {
    serial: device.serial,
    state: device.state,
    transportId: device.transportId.toString(),
  };

  if (device.product !== undefined) {
    summary.product = device.product;
  }
  if (device.model !== undefined) {
    summary.model = device.model;
  }
  if (device.device !== undefined) {
    summary.device = device.device;
  }

  return summary;
}
