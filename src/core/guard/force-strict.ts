export function isForceStrictEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PALMO_FORCE_STRICT;
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isForceStrictEnforced(
  ...envs: ReadonlyArray<NodeJS.ProcessEnv | undefined>
): boolean {
  if (isForceStrictEnabled(process.env)) {
    return true;
  }
  for (const env of envs) {
    if (env !== undefined && isForceStrictEnabled(env)) {
      return true;
    }
  }
  return false;
}
