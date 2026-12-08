# Development

## Prerequisites
- Node.js 22+ and npm (the unit test script relies on Node expanding the test glob itself, also on Windows).
- Optional: `clang` and `ld.lld` (LLVM ≥ 14), only to rebuild the fixture ELFs (`test/fixtures/build.sh`).
- Optional: Playwright with Chromium for the webview check. Linux needs `xvfb-run` for the integration test.

## Build and test
```bash
npm ci
npm run build          # dist/extension.js, dist/bridge.js, dist/graph.js (+ vendor files, demo ELFs)
npm run typecheck
npm test               # unit tests: DWARF parser, target/bridge, DAP sessions, live watch (simulator)
npm run test:webview   # graph webview in headless Chromium
npm run test:integration   # real VS Code (downloads it into .vscode-test/); Linux: xvfb-run -a npm run test:integration
npm run package        # → am243x-live-debug.vsix
```

## Debugging the extension
Open the folder in VS Code, run `npm run watch`, and start an *Extension Development Host* (F5 with a standard
"Run Extension" configuration). In the host, run **AM243x: Start Simulator Demo**.

Run the bridge on its own for debugging:
```bash
node dist/bridge.js --sim --log bridge.log     # prints AM243X_BRIDGE_PORT=<port>
```

## Screenshots
`test/ui/screenshot.cjs` drives the real VS Code UI through the demo with Playwright and saves screenshots. It
needs the VS Code download from the integration test.
```bash
xvfb-run -a -s "-screen 0 1600x1000x24" node test/ui/screenshot.cjs docs/images/shot
```

## Release
Push a tag `v<version>` matching `package.json`. CI builds the `.vsix` and attaches it to a GitHub release.
Every CI run also uploads the `.vsix` as a build artifact.
