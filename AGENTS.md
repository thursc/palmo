# AGENTS.md — Palmo

Guidelines for automated coding agents contributing to this repository.

## Stack & Architecture

- **Runtime:** Node.js `>= 24` LTS (Strict ESM), TypeScript (`strict`), `oxlint`, `vitest`.
- **Core dependencies:** `@yume-chan/adb`, `@yume-chan/adb-server-node-tcp`, `@yume-chan/adb-scrcpy`, `@yume-chan/scrcpy`, `@modelcontextprotocol/sdk`, `zod`, `yaml`.
- **Thin adapters:** Keep domain logic in `src/core/`; `src/cli/index.ts` and `src/mcp/` (`stdio`-only, 10 tools) are thin adapters. Read `docs/architecture.md` before modifying core modules.
- **License hygiene:** Keep the repository MIT-clean and generic. Never commit third-party binaries, GPLv3 datasets (`uad_lists.json` and `scrcpy-server` belong in `PALMO_DATA_DIR`), or device-specific hardcodes.

## Hardware & Privacy Sandbox (Inviolable)

- **NEVER** run automated tests against real Android hardware, a live ADB server (`127.0.0.1:5037`), live network endpoints, or the user's real `PALMO_DATA_DIR`. Tests must use mocks and `os.tmpdir()`.
- **NEVER** execute mutating or destructive commands (`debloat --apply`, `apply`) on a real device without running `--dry-run` first and obtaining explicit user approval.
- **NEVER** commit real device serials, screenshots, raw dumps, `profiles/local/`, or secrets.

## Verification & Git

- Check `git status --short` before editing and before committing.
- Run `npm run lint`, `npm run typecheck`, `npm run build`, and `npm test` and confirm all pass before finishing. Never weaken tests or swallow errors to force green checks.
- Stage files explicitly (`git add <file>`); never push without explicit user authorization.
