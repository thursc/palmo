import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  UAD_CATALOG_URL,
  getUadCatalogPath,
  loadUadCatalog,
  lookupUadPackage,
  parseUadCatalogJson,
  syncUadCatalog,
} from "../../src/core/apps/uad.js";
import { PalmoError } from "../../src/core/types.js";

const tempDirs: string[] = [];

function createTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-uad-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SAMPLE_UAD_JSON = {
  "com.example.bloat": {
    list: "Oem",
    description: "Preinstalled promotional bloatware.",
    dependencies: [],
    neededBy: [],
    labels: ["telemetry"],
    removal: "Recommended",
  },
  "com.example.optional": {
    list: "Google",
    description: "Optional companion app.",
    removal: "Advanced",
  },
  "com.example.expert": {
    list: "Aosp",
    description: "Advanced system integration.",
    removal: "Expert",
  },
  "com.example.critical": {
    list: "Aosp",
    description: "Critical component causing bootloop if removed.",
    removal: "Unsafe",
  },
};

describe("UAD-ng catalog (uad.ts)", () => {
  it("syncs catalog atomically via injected fetchImpl and loads it back cleanly", async () => {
    const dataDir = createTempDataDir();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(UAD_CATALOG_URL);
      return new Response(JSON.stringify(SAMPLE_UAD_JSON), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const syncResult = await syncUadCatalog(dataDir, { fetchImpl: fetchMock });

    expect(syncResult.url).toBe(UAD_CATALOG_URL);
    expect(syncResult.path).toBe(getUadCatalogPath(dataDir));
    expect(syncResult.packageCount).toBe(4);
    expect(syncResult.tierCounts).toEqual({
      Recommended: 1,
      Advanced: 1,
      Expert: 1,
      Unsafe: 1,
    });

    const cacheEntries = readdirSync(path.join(dataDir, "cache"));
    expect(cacheEntries).toEqual(["uad_lists.json"]);

    const loaded = await loadUadCatalog(dataDir);
    expect(loaded.packageCount).toBe(4);
    expect(lookupUadPackage(loaded, "com.example.bloat")).toEqual({
      list: "Oem",
      description: "Preinstalled promotional bloatware.",
      dependencies: [],
      neededBy: [],
      labels: ["telemetry"],
      removal: "Recommended",
    });
    expect(lookupUadPackage(loaded, "com.example.optional")).toEqual({
      list: "Google",
      description: "Optional companion app.",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Advanced",
    });
    expect(lookupUadPackage(loaded, "com.example.missing")).toBeUndefined();
    expect(lookupUadPackage(loaded, "toString")).toBeUndefined();
    expect(lookupUadPackage(loaded, "constructor")).toBeUndefined();
  });

  it("throws UAD_CATALOG_MISSING instructing palmo uad sync when cache file is absent", async () => {
    const dataDir = createTempDataDir();

    await expect(loadUadCatalog(dataDir)).rejects.toMatchObject({
      code: "UAD_CATALOG_MISSING",
      retryable: false,
    });

    try {
      await loadUadCatalog(dataDir);
    } catch (error) {
      expect(error).toBeInstanceOf(PalmoError);
      expect((error as PalmoError).message).toContain("palmo uad sync");
    }
  });

  it("maps HTTP failures and network errors cleanly without overwriting existing cache", async () => {
    const dataDir = createTempDataDir();
    const okFetch = vi.fn(async () => new Response(JSON.stringify(SAMPLE_UAD_JSON), { status: 200 })) as unknown as typeof fetch;
    await syncUadCatalog(dataDir, { fetchImpl: okFetch });
    const originalContent = await readFile(getUadCatalogPath(dataDir), "utf8");

    const fetch503 = vi.fn(async () => new Response("Service Unavailable", { status: 503 })) as unknown as typeof fetch;
    await expect(syncUadCatalog(dataDir, { fetchImpl: fetch503 })).rejects.toMatchObject({
      code: "UAD_SYNC_FAILED",
      retryable: true,
    });

    const fetch404 = vi.fn(async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    await expect(syncUadCatalog(dataDir, { fetchImpl: fetch404 })).rejects.toMatchObject({
      code: "UAD_SYNC_FAILED",
      retryable: false,
    });

    const fetchNetworkErr = vi.fn(async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(syncUadCatalog(dataDir, { fetchImpl: fetchNetworkErr })).rejects.toMatchObject({
      code: "UAD_SYNC_FAILED",
      retryable: true,
    });

    const fetchBadJson = vi.fn(async () => new Response("{not-json", { status: 200 })) as unknown as typeof fetch;
    await expect(syncUadCatalog(dataDir, { fetchImpl: fetchBadJson })).rejects.toMatchObject({
      code: "INVALID_UAD_CATALOG",
      retryable: false,
    });

    const afterFailures = await readFile(getUadCatalogPath(dataDir), "utf8");
    expect(afterFailures).toBe(originalContent);
  });

  it("rejects malformed schemas, empty catalogs, invalid removal tiers, and prototype keys", () => {
    expect(() => parseUadCatalogJson([])).toThrowError(PalmoError);
    expect(() => parseUadCatalogJson(null)).toThrowError(PalmoError);
    expect(() => parseUadCatalogJson({})).toThrowError(PalmoError);

    expect(() =>
      parseUadCatalogJson({
        "com.example.bad": {
          list: "Misc",
          description: "Bad tier",
          removal: "Unlisted",
        },
      }),
    ).toThrowError(PalmoError);

    const withProto = JSON.parse(
      '{"__proto__":{"list":"Misc","description":"x","removal":"Recommended"}}',
    ) as unknown;
    expect(() => parseUadCatalogJson(withProto)).toThrowError(PalmoError);
  });

  it("enforces maxBytes and safe HTTP(S) URLs on syncUadCatalog", async () => {
    const dataDir = createTempDataDir();
    const oversizedFetch = vi.fn(
      async () => new Response(JSON.stringify(SAMPLE_UAD_JSON), { status: 200 }),
    ) as unknown as typeof fetch;

    await expect(
      syncUadCatalog(dataDir, { fetchImpl: oversizedFetch, maxBytes: 16 }),
    ).rejects.toMatchObject({
      code: "INVALID_UAD_CATALOG",
      retryable: false,
    });

    await expect(
      syncUadCatalog(dataDir, { fetchImpl: oversizedFetch, url: "file:///etc/passwd" }),
    ).rejects.toMatchObject({
      code: "UNSAFE_URL",
      retryable: false,
    });
  });

  it("rejects corrupted cached JSON on loadUadCatalog", async () => {
    const dataDir = createTempDataDir();
    const cacheDir = path.join(dataDir, "cache");
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(cacheDir, "uad_lists.json"), "{broken", "utf8");

    await expect(loadUadCatalog(dataDir)).rejects.toMatchObject({
      code: "INVALID_UAD_CATALOG",
      retryable: false,
    });
  });
});
