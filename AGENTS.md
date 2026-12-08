# AGENTS.md

Instructions for coding agents working in this repository.

## What this is
A VS Code extension: a multicore debugger for the TI AM243x (4× Cortex-R5F) through the TI debug server (CCS 20+
Scripting API), with non-intrusive live watch, live graph and peripheral views. The user tests on hardware
(Blackhawk XDS560v2, Windows); the agent environment has no hardware, so everything is developed against the
built-in simulator (`src/bridge/sim`). Read `docs/ARCHITECTURE.md` first.

## Commands
- Build: `npm run build` (must run before tests that use `dist/`: unit tests start `dist/bridge.js`).
- Typecheck: `npm run typecheck`
- Unit tests: `npm test`
- Webview check: `npm run test:webview` (needs Playwright + Chromium)
- End-to-end in real VS Code: `xvfb-run -a npm run test:integration`
- Package: `npm run package`

Run build, typecheck and `npm test` before every commit; run the webview and integration checks when touching
`webview/`, `src/ext/` or `src/extension.ts`.

## Rules
- The simulator must mirror the CCS Scripting API surface the bridge uses. When the bridge starts calling a new
  API, add it to `src/bridge/ccsApi.ts` and the simulator, and mark it *unverified* in `docs/LIMITATIONS.md`
  until it has been confirmed on hardware.
- Keep `docs/TESTING.md` (hardware checklist) in sync with user-visible features.
- VS Code tree views: never fire `onDidChangeTreeData` more often than every ~300 ms (`REFRESH_MS`): VS Code
  debounces tree refreshes and a faster stream starves the view.
- The graph palette is fixed (8 categorical colors, light/dark steps); signals never get generated colors.
- Fixture ELFs are committed; rebuild with `test/fixtures/build.sh` only when `app.c` or `rtos.c` changes
  (needs clang/lld).
- Do not put model identifiers or personal data in commits, code or docs.

## Open decisions (owned by the user, do not decide them)
Tracked in `docs/DECISIONS.md`. Only the user closes a decision; do not treat implementation as a decision.
