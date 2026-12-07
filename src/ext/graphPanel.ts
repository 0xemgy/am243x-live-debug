import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LiveWatchEngine, SampleBatch, WatchEntry } from "../live/liveWatch";

const MAX_SIGNALS = 8;

/**
 * Hosts the live graph webview. Signals are live watch entries (scalars). Samples are
 * forwarded in batches (~25 Hz) so the webview is not flooded at high sample rates.
 */
export class GraphPanel {
  private static current?: GraphPanel;
  private panel: vscode.WebviewPanel;
  private signals: { id: number; slot: number }[] = [];
  private pendingT: number[] = [];
  private pendingV = new Map<number, (number | null)[]>();
  private flushTimer?: NodeJS.Timeout;
  private ready = false;
  private disposables: vscode.Disposable[] = [];
  private rec?: { file: string; stream: fs.WriteStream; ids: number[] };

  static show(ctx: vscode.ExtensionContext, lw: LiveWatchEngine): GraphPanel {
    if (GraphPanel.current) {
      GraphPanel.current.panel.reveal(undefined, true);
      return GraphPanel.current;
    }
    GraphPanel.current = new GraphPanel(ctx, lw);
    return GraphPanel.current;
  }

  static get instance() {
    return GraphPanel.current;
  }

  private constructor(private readonly ctx: vscode.ExtensionContext, private readonly lw: LiveWatchEngine) {
    const dist = vscode.Uri.joinPath(ctx.extensionUri, "dist");
    this.panel = vscode.window.createWebviewPanel("am243x.graph", "Live Graph", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    const html = fs.readFileSync(path.join(ctx.extensionPath, "dist", "graph.html"), "utf8");
    this.panel.webview.html = html.replace(/\{\{cspSource\}\}/g, this.panel.webview.cspSource).replace(/\{\{base\}\}/g, this.panel.webview.asWebviewUri(dist).toString());
    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m)),
    );
    const onSamples = (b: SampleBatch) => this.onSamples(b);
    const onChanged = () => this.syncSeries();
    lw.on("samples", onSamples);
    lw.on("changed", onChanged);
    this.disposables.push({ dispose: () => (lw.off("samples", onSamples), lw.off("changed", onChanged)) });
    // restore signals graphed in a previous session (by label, entries persist in the workspace)
    const savedLabels = ctx.workspaceState.get<string[]>("am243x.graph.labels", []);
    for (const e of lw.entries) if (savedLabels.includes(this.labelOf(e))) this.signals.push({ id: e.id, slot: this.freeSlot() });
  }

  private labelOf(e: WatchEntry) {
    return `${e.spec.core}: ${e.spec.expr}`;
  }

  private freeSlot(): number {
    for (let s = 0; s < MAX_SIGNALS; s++) if (!this.signals.some((x) => x.slot === s)) return s;
    return -1;
  }

  /** Add a scalar live watch entry as a signal. */
  add(e: WatchEntry): boolean {
    if (this.signals.some((s) => s.id === e.id)) return true;
    const slot = this.freeSlot();
    if (slot < 0) {
      void vscode.window.showWarningMessage(`The live graph shows at most ${MAX_SIGNALS} signals (one distinct color each). Remove one first.`);
      return false;
    }
    this.signals.push({ id: e.id, slot });
    this.syncSeries();
    return true;
  }

  has(id: number) {
    return this.signals.some((s) => s.id === id);
  }

  private seriesInfo() {
    const out: { id: number; label: string; slot: number }[] = [];
    for (const s of this.signals) {
      const e = this.lw.entries.find((x) => x.id === s.id);
      if (e) out.push({ id: s.id, label: this.labelOf(e), slot: s.slot });
    }
    return out;
  }

  private syncSeries() {
    // drop signals whose entry was removed
    this.signals = this.signals.filter((s) => this.lw.entries.some((e) => e.id === s.id));
    void this.ctx.workspaceState.update("am243x.graph.labels", this.seriesInfo().map((s) => s.label));
    if (this.ready) void this.panel.webview.postMessage({ type: "series", series: this.seriesInfo() });
  }

  private rate(): number | undefined {
    const e = this.lw.entries.find((x) => this.has(x.id));
    return e ? this.lw.rateOf(e) : undefined;
  }

  private onSamples(b: SampleBatch) {
    if (!this.signals.length) return;
    let any = false;
    for (const s of this.signals) if (b.values.has(s.id)) any = true;
    if (!any) return;
    this.pendingT.push(b.t);
    const n = this.pendingT.length;
    for (const s of this.signals) {
      let arr = this.pendingV.get(s.id);
      if (!arr) this.pendingV.set(s.id, (arr = []));
      while (arr.length < n - 1) arr.push(null);
      arr.push(b.values.get(s.id) ?? null);
    }
    if (this.rec) this.rec.stream.write(b.t.toFixed(6) + "," + this.rec.ids.map((id) => (b.values.has(id) ? String(b.values.get(id)) : "")).join(",") + "\n");
    this.flushTimer ??= setTimeout(() => this.flush(), 40);
  }

  private flush() {
    this.flushTimer = undefined;
    if (!this.pendingT.length) return;
    const v: Record<string, (number | null)[]> = {};
    for (const [id, arr] of this.pendingV) {
      while (arr.length < this.pendingT.length) arr.push(null);
      v[String(id)] = arr;
    }
    // posted even while hidden (retainContextWhenHidden) so the history stays complete
    if (this.ready) void this.panel.webview.postMessage({ type: "data", t: this.pendingT, v });
    this.pendingT = [];
    this.pendingV = new Map();
  }

  /** The sample clock restarted (new connection). */
  reset() {
    if (this.ready) void this.panel.webview.postMessage({ type: "reset" });
  }

  private async onMessage(m: any) {
    switch (m.type) {
      case "ready":
        this.ready = true;
        void this.panel.webview.postMessage({
          type: "init",
          series: this.seriesInfo(),
          maxPoints: vscode.workspace.getConfiguration("am243x").get<number>("graph.maxPoints", 200000),
          rateHz: this.rate(),
        });
        void this.panel.webview.postMessage({ type: "recording", file: this.rec ? path.basename(this.rec.file) : null });
        break;
      case "remove":
        this.signals = this.signals.filter((s) => s.id !== m.id);
        this.syncSeries();
        break;
      case "setRate":
        for (const s of this.signals) this.lw.setRate(s.id, Number(m.hz));
        void this.panel.webview.postMessage({ type: "rate", rateHz: Number(m.hz) });
        break;
      case "saveCsv": {
        const ws = vscode.workspace.workspaceFolders?.[0]?.uri;
        const uri = await vscode.window.showSaveDialog({ defaultUri: ws ? vscode.Uri.joinPath(ws, m.name) : undefined, filters: { CSV: ["csv"] } });
        if (uri) {
          await vscode.workspace.fs.writeFile(uri, Buffer.from(m.csv, "utf8"));
          void vscode.window.showInformationMessage(`Saved ${path.basename(uri.fsPath)}`);
        }
        break;
      }
      case "record":
        if (m.on) await this.startRecording();
        else this.stopRecording();
        break;
    }
  }

  private async startRecording() {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const uri = await vscode.window.showSaveDialog({ defaultUri: ws ? vscode.Uri.joinPath(ws, `recording-${stamp}.csv`) : undefined, filters: { CSV: ["csv"] }, title: "Record live samples to…" });
    if (!uri) return;
    const info = this.seriesInfo();
    const stream = fs.createWriteStream(uri.fsPath);
    stream.write("t_s," + info.map((s) => `"${s.label.replace(/"/g, '""')}"`).join(",") + "\n");
    this.rec = { file: uri.fsPath, stream, ids: info.map((s) => s.id) };
    void this.panel.webview.postMessage({ type: "recording", file: path.basename(uri.fsPath) });
  }

  private stopRecording() {
    if (!this.rec) return;
    const f = this.rec.file;
    this.rec.stream.end();
    this.rec = undefined;
    void this.panel.webview.postMessage({ type: "recording", file: null });
    void vscode.window.showInformationMessage(`Recording saved: ${f}`, "Open").then((a) => a && vscode.commands.executeCommand("vscode.open", vscode.Uri.file(f)));
  }

  dispose() {
    this.stopRecording();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    if (GraphPanel.current === this) GraphPanel.current = undefined;
  }
}
