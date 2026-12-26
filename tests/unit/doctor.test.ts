import { describe, expect, it } from "vitest";
import { runDoctor, type DoctorOptions } from "../../src/core/diag/doctor.js";

const ready: DoctorOptions = {
  nodeVersion: "24.0.0",
  transport: { listDevices: async () => [{ serial: "mock", state: "device" }] },
  resolveScrcpy: async () => "server",
  resolveDex: async () => "helper",
  verifyDex: async path => ({ path, expectedSha256: "a", sha256: "a", sizeBytes: 123 }),
};

describe("doctor", () => {
  it("requires authorized ADB and verified helpers for ready", async () => {
    expect(await runDoctor(ready)).toMatchObject({ verdict: "ready", nextSteps: [] });
  });
  it("orders optional recovery steps", async () => {
    const report = await runDoctor({ ...ready, resolveScrcpy: async () => null, resolveDex: async () => null });
    expect(report.verdict).toBe("degraded");
    expect(report.nextSteps).toEqual([expect.stringContaining("palmo scrcpy sync"), expect.stringContaining("build-dex.ps1")]);
  });
  it("distinguishes corrupt and unverified helpers", async () => {
    expect(await runDoctor({ ...ready, verifyDex: async () => { throw new Error("checksum mismatch"); } }))
      .toMatchObject({ verdict: "degraded", checks: { uiDaemon: { status: "error", message: "checksum mismatch" } } });
    expect(await runDoctor({ ...ready, verifyDex: async path => ({ path, expectedSha256: null, sha256: "a", sizeBytes: 123 }) }))
      .toMatchObject({ verdict: "degraded", checks: { uiDaemon: { status: "unverified" } } });
  });
  it.each(["offline", "unauthorized"] as const)("blocks %s devices", async state => {
    const report = await runDoctor({ ...ready, transport: { listDevices: async () => [{ serial: "mock", state }] } });
    expect(report.verdict).toBe("blocked");
    expect(report.nextSteps[0]).toContain(state === "unauthorized" ? "authorize" : "reconnect");
  });
  it("reports missing devices, old Node and failed ADB", async () => {
    expect((await runDoctor({ ...ready, transport: { listDevices: async () => [] } })).verdict).toBe("blocked");
    expect((await runDoctor({ ...ready, nodeVersion: "23.9.0" })).verdict).toBe("blocked");
    const report = await runDoctor({ ...ready, transport: { listDevices: async () => { throw new Error("offline"); } } });
    expect(report).toMatchObject({ verdict: "blocked", checks: { adb: { status: "blocked" } } });
    expect(report.nextSteps[0]).toContain("adb start-server");
  });
});
