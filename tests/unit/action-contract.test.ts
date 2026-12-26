import { expect, it } from "vitest";
import { boundedInt, limits, snapshotIssue } from "../../src/core/ui/action-contract.js";
import { UiActionBatchSchema } from "../../src/core/ui/actions/types.js";

it("shares inclusive integer bounds", () => {
  for (const range of [limits.waitMs, limits.timeoutMs, limits.maxNodes, limits.maxDimension, limits.quietMs, limits.settleTimeoutMs]) {
    const schema = boundedInt(range);
    for (const value of [range.min, range.max]) expect(schema.safeParse(value).success).toBe(true);
    for (const value of [range.min - 1, range.max + 1, range.min + 0.5]) expect(schema.safeParse(value).success).toBe(false);
  }
  const batch = Array.from({ length: limits.maxBatchActions }, () => ({ type: "wait", ms: limits.waitMs.max }));
  expect(UiActionBatchSchema.safeParse(batch).success).toBe(true);
  expect(UiActionBatchSchema.safeParse([...batch, batch[0]]).success).toBe(false);
});

it("validates snapshot combinations consistently", () => {
  for (const kind of ["snap", "act"] as const) {
    const options = { thenSnapshot: kind === "act", sinceStateHash: "hash" };
    expect(snapshotIssue(kind, options)).toBeDefined();
    expect(snapshotIssue(kind, { ...options, delta: true, format: "full" })).toBeDefined();
    expect(snapshotIssue(kind, { ...options, delta: true, format: "compact" })).toBeUndefined();
  }
  expect(snapshotIssue("snap", { delta: true })).toBeDefined();
  expect(snapshotIssue("act", { thenSnapshot: true, delta: true })).toBeUndefined();
  for (const option of [{ format: "full" as const }, { delta: false }, { settleTimeoutMs: 0 }, { sinceStateHash: "hash" }]) {
    expect(snapshotIssue("act", { thenSnapshot: false, ...option })).toBeDefined();
  }
  expect(snapshotIssue("launch", { thenSnapshot: true, delta: true })).toBeDefined();
});
