## Summary

<!-- Briefly describe what this PR changes and why. -->

## Related Issue

<!-- Link any related issue, e.g. Closes #123 -->

## Changes

-

## Verification

Confirm all required checks pass locally:

- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm run build`
- [ ] `npm test`

## Checklist

- [ ] Automated tests use only mocks and `os.tmpdir()` (no real Android hardware, live ADB `127.0.0.1:5037`, live network calls, or personal `PALMO_DATA_DIR`).
- [ ] No real device serials, screenshots, raw device dumps, `profiles/local/`, or secrets are included.
- [ ] Repository remains MIT-clean and device-generic (no third-party binaries or GPLv3 datasets committed).
- [ ] Documentation (`README.md`, `README.pt-BR.md`, `docs/`, `CHANGELOG.md`) updated if behavior, flags, or schemas changed.
