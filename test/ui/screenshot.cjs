// Drives the real VS Code UI (downloaded by the integration test into .vscode-test/) through the
// simulator demo and saves screenshots. Usage (Linux): xvfb-run -a -s "-screen 0 1600x1000x24" \
//   node test/ui/screenshot.cjs <out-prefix>   → <out-prefix>-1.png … -5.png
const { _electron } = require("playwright");
const path = require("path");
const fs = require("fs");
const os = require("os");
(async () => {
  const root = path.join(__dirname, "../..");
  const vsdir = fs.readdirSync(path.join(root, ".vscode-test")).find((d) => d.startsWith("vscode-linux"));
  if (!vsdir) throw new Error("run the integration test first (downloads VS Code into .vscode-test/)");
  const exe = path.join(root, ".vscode-test", vsdir, "code");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), "ud-"));
  fs.mkdirSync(path.join(ud, "User"), { recursive: true });
  fs.writeFileSync(path.join(ud, "User/settings.json"), JSON.stringify({ "workbench.startupEditor": "none", "window.zoomLevel": 0, "workbench.colorTheme": "Default Dark Modern", "chat.disableAIFeatures": true, "workbench.secondarySideBar.defaultVisibility": "hidden" }));
  const app = await _electron.launch({ executablePath: exe, args: [ws, `--extensionDevelopmentPath=${root}`, `--user-data-dir=${ud}`, "--disable-extensions", "--disable-gpu", "--no-sandbox", "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust"] });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1600, height: 1000 });
  await win.waitForTimeout(4000);
  const cmd = async (name) => {
    await win.keyboard.press("F1");
    await win.waitForTimeout(400);
    await win.keyboard.type(name);
    await win.waitForTimeout(600);
    await win.keyboard.press("Enter");
  };
  await cmd("AM243x: Start Simulator Demo");
  await win.waitForTimeout(6000);
  await cmd("View: Show Run and Debug");
  await win.waitForTimeout(800);

  await win.screenshot({ path: process.argv[2] + "-1.png" });
  await cmd("AM243x: Run All Cores");
  await win.waitForTimeout(4000);
  await win.screenshot({ path: process.argv[2] + "-2.png" });
  // expand the struct in live watch and the GTC0 peripheral
  for (const label of ["g_motor", "GTC0"]) {
    const el = win.locator(`.monaco-list-row[aria-label*="${label}"]`).first();
    if (await el.count()) await el.click();
    await win.waitForTimeout(800);
  }
  await win.waitForTimeout(1500);
  await win.screenshot({ path: process.argv[2] + "-3.png" });
  // RTOS Tasks view (live), then halt and show the tasks as threads in the Call Stack
  await cmd("RTOS Tasks: Focus on RTOS Tasks View");
  await win.waitForTimeout(2500);
  await win.screenshot({ path: process.argv[2] + "-4.png" });
  await cmd("AM243x: Halt All Cores");
  await win.waitForTimeout(2500);
  const sensor = win.locator(`.monaco-list-row[aria-label*="sensor"]`).first();
  if (await sensor.count()) {
    await sensor.click();
    await win.keyboard.press("ArrowRight");
  }
  await win.waitForTimeout(1500);
  const frame = win.locator(`.monaco-list-row[aria-label*="prvSensorTask"]`).first();
  if (await frame.count()) await frame.click();
  await win.waitForTimeout(1500);
  await win.screenshot({ path: process.argv[2] + "-5.png" });
  await app.close();
})().catch((e) => { console.error(e); process.exit(1); });
