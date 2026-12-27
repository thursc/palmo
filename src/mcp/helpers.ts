import { HistoryStore } from "../core/history/history.js";
import type { PalmoMcpServerDeps } from "./contract.js";
import { invalidArgumentsError } from "./results.js";

type OptionalKeys<T> = {
  [K in keyof T]: undefined extends T[K] ? K : never;
}[keyof T];

type Defined<T> = Omit<T, OptionalKeys<T>> & {
  [K in OptionalKeys<T>]?: Exclude<T[K], undefined>;
};

/** Drops `undefined` entries so option objects satisfy `exactOptionalPropertyTypes`. */
export function omitUndefined<T extends object>(source: T): Defined<T> {
  const entries = Object.entries(source).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries) as Defined<T>;
}

export function envOptions(
  env: NodeJS.ProcessEnv | undefined,
): { env: NodeJS.ProcessEnv } | undefined {
  return env !== undefined ? { env } : undefined;
}

export function buildHistoryStore(deps: PalmoMcpServerDeps): HistoryStore {
  if (deps.historyStore !== undefined) {
    return deps.historyStore;
  }
  return new HistoryStore(omitUndefined({ dataDir: deps.dataDir, env: deps.env }));
}

export function assertDisallowedFields(
  context: string,
  fields: Readonly<Record<string, unknown>>,
): void {
  const provided = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([name]) => name);

  if (provided.length > 0) {
    const names = provided.map((name) => `"${name}"`).join(", ");
    throw invalidArgumentsError(`Parameter(s) ${names} are not valid for ${context}.`);
  }
}
