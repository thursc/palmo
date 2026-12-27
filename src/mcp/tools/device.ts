import {
  getDeviceDiag,
  getDeviceInfo,
  listEnrichedDevices,
} from "../../core/diag/diagnostics.js";
import type { RegisterPalmoTool } from "../contract.js";
import type { McpResources } from "../resources.js";
import { formatJsonResult } from "../results.js";
import {
  DeviceDiagInputSchema,
  DeviceInfoInputSchema,
  DeviceListInputSchema,
  READ_ONLY_ANNOTATIONS,
} from "../schemas/common.js";

export function registerDeviceTools(
  register: RegisterPalmoTool,
  resources: McpResources,
): void {
  const { env } = resources.deps;

  register({
    name: "device_list",
    description:
      "List Android serials, states, models, OEMs and OS versions.",
    schema: DeviceListInputSchema,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (args) => {
      const devices = await listEnrichedDevices(resources.getTransport(), args.device);
      return formatJsonResult({ devices, count: devices.length });
    },
  });

  register({
    name: "device_info",
    description:
      "Device summary: model, OEM, Android, battery, display and /data.",
    schema: DeviceInfoInputSchema,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (args) => {
      const info = await getDeviceInfo(resources.getTransport(), args.device, env);
      return formatJsonResult({
        ...info,
        guardMode: "strict" as const,
      });
    },
  });

  register({
    name: "device_diag",
    description:
      "Diagnose battery, wakelocks, RAM and /data.",
    schema: DeviceDiagInputSchema,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (args) => {
      const diag = await getDeviceDiag(resources.getTransport(), args.device, env);
      return formatJsonResult(diag);
    },
  });
}
