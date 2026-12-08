// Runs the extension inside a real VS Code (downloaded once into .vscode-test/) against the
// simulator. On Linux without a display, run under xvfb-run. Usage: node test/integration/run.mjs
import { runTests } from "@vscode/test-electron";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const workspace = mkdtempSync(join(tmpdir(), "am243x-ws-"));
try {
  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, "test/integration/suite.cjs"),
    launchArgs: [workspace, "--disable-extensions", "--disable-gpu", "--no-sandbox", "--skip-welcome", "--skip-release-notes"],
    version: process.env.VSCODE_VERSION ?? "stable",
  });
} catch (e) {
  console.error("integration tests failed:", e);
  process.exit(1);
}
