# Contributing to Palmo

Thank you for your interest in contributing to Palmo. Please review these guidelines before opening an issue or pull request.

## Requirements

- **Node.js `>= 24` LTS** (Strict ESM, TypeScript `strict`)
- **npm** (bundled with Node.js 24+)

## Local Setup

```bash
git clone https://github.com/thursc/palmo.git
cd palmo
npm ci
npm run build
npm test
```

## Architecture & Scope

- Keep domain logic inside `src/core/`.
- Keep `src/cli/index.ts` and `src/mcp/` (`stdio`-only, 10 tools) as thin adapters over core modules.
- Read [`docs/architecture.md`](./docs/architecture.md) and [`AGENTS.md`](./AGENTS.md) before modifying core modules.

## Testing & Hardware/Privacy Sandbox

These safety rules are strict:

- **Mocks & temp dirs only:** Automated tests must use mocks and `os.tmpdir()`. Never write or run automated tests against real Android hardware, a live ADB server (`127.0.0.1:5037`), live network endpoints, or your personal `PALMO_DATA_DIR`.
- **Dry-run before real-device mutations:** When testing manually against a real device, always run `--dry-run` first and obtain explicit user approval before executing mutating or destructive commands (`debloat --apply`, `apply`, `storage trash --apply`, `storage move --apply`).
- **No sensitive or local artifacts:** Never commit real device serials, screenshots, raw dumps, `profiles/local/`, or secrets.
- **No weakening checks:** Never weaken tests or swallow errors in empty `catch {}` blocks to make checks pass.

## License & Repository Hygiene

- Palmo is MIT-licensed and device-generic.
- Never commit third-party binaries, GPLv3 datasets (`uad_lists.json` and `scrcpy-server` belong in `PALMO_DATA_DIR` outside Git), or device-specific hardcodes.

## Verification Before Opening a PR

Run the full verification suite locally and make sure everything passes cleanly:

```bash
npm run lint
npm run typecheck
npm run build
npm test
```

Keep pull requests focused on a single concern, include unit tests for new behavior or bug fixes, and update documentation when CLI flags, MCP schemas, or security invariants change.

## Reporting Bugs & Security Issues

- Use the GitHub issue forms for [bug reports](https://github.com/thursc/palmo/issues/new?template=bug_report.yml) and [feature requests](https://github.com/thursc/palmo/issues/new?template=feature_request.yml).
- **Security vulnerabilities:** Do **not** open a public issue. Follow [`SECURITY.md`](./SECURITY.md) and report privately through [GitHub Security Advisories](https://github.com/thursc/palmo/security/advisories/new).

## License

By contributing to Palmo, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
