import { ChildProcess, spawn } from "child_process";
import { EventEmitter } from "events";
import * as net from "net";
import { BRIDGE_PORT_MARKER, decode, encode } from "../common/protocol";

export class BridgeError extends Error {
  constructor(message: string, public readonly method: string, public readonly remoteName?: string) {
    super(message);
    this.name = "BridgeError";
  }
}

export interface SpawnOptions {
  /** Node executable used to run the bridge (CCS-bundled Node for real hardware). */
  nodePath: string;
  bridgeScript: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  startTimeoutMs?: number;
}

/**
 * JSON-RPC client for the bridge process.
 * Events: 'notification' (method, params), 'stderr' (text), 'stdout' (text), 'exit' (code).
 */
export class BridgeClient extends EventEmitter {
  private sock?: net.Socket;
  private proc?: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  private buf = "";
  private closed = false;

  static async start(opts: SpawnOptions): Promise<BridgeClient> {
    const c = new BridgeClient();
    await c.launch(opts);
    return c;
  }

  private launch(opts: SpawnOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(opts.nodePath, [opts.bridgeScript, ...opts.args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;
      let out = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          proc.kill();
          reject(new Error(`debugger bridge did not start within ${opts.startTimeoutMs ?? 20000} ms. Output:\n${out}`));
        }
      }, opts.startTimeoutMs ?? 20000);
      proc.stdout!.setEncoding("utf8");
      proc.stdout!.on("data", (chunk: string) => {
        this.emit("stdout", chunk);
        if (settled) return;
        out += chunk;
        const m = new RegExp(`${BRIDGE_PORT_MARKER}(\\d+)`).exec(out);
        if (m) {
          settled = true;
          clearTimeout(timer);
          this.connect(Number(m[1])).then(resolve, reject);
        }
      });
      proc.stderr!.setEncoding("utf8");
      proc.stderr!.on("data", (chunk: string) => {
        out += chunk;
        this.emit("stderr", chunk);
      });
      proc.on("error", (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`cannot start ${opts.nodePath}: ${e.message}`));
        }
      });
      proc.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`debugger bridge exited with code ${code}. Output:\n${out}`));
        }
        this.onClosed(`bridge process exited (code ${code})`);
        this.emit("exit", code);
      });
    });
  }

  private connect(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => resolve());
      sock.setNoDelay(true);
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => this.onData(chunk));
      sock.on("error", (e) => {
        reject(e);
        this.onClosed(e.message);
      });
      sock.on("close", () => this.onClosed("connection closed"));
      this.sock = sock;
    });
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = decode(line);
      } catch {
        continue;
      }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new BridgeError(msg.error.message, p.method, msg.error.name));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.emit("notification", msg.method, msg.params);
      }
    }
  }

  private onClosed(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new BridgeError(`debugger bridge disconnected: ${reason}`, p.method));
    this.pending.clear();
  }

  get isClosed() {
    return this.closed;
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    if (this.closed || !this.sock) return Promise.reject(new BridgeError("debugger bridge is not running", method));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.sock!.write(encode({ id, method, params }) + "\n");
    });
  }

  async close() {
    if (!this.closed) {
      try {
        await Promise.race([this.request("shutdown"), new Promise((r) => setTimeout(r, 1500))]);
      } catch {
        /* ignore */
      }
    }
    this.sock?.destroy();
    setTimeout(() => this.proc?.kill(), 2000).unref?.();
  }
}
