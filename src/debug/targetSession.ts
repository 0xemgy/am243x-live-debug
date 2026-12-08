import { DebugSession, InitializedEvent, OutputEvent, TerminatedEvent } from "@vscode/debugadapter";
import { DebugProtocol } from "@vscode/debugprotocol";
import { Target } from "../backend/target";

export interface TargetSessionOptions {
  /** Connects to the target (shows progress, starts the per-core child sessions). */
  connect(args: any, log: (msg: string) => void): Promise<Target>;
  disconnect(): Promise<void>;
  restartAll(): Promise<void>;
}

/**
 * Parent session of a multicore launch. It owns the connection; every core is debugged in
 * its own child session (CoreDebugSession) shown underneath it in the Call Stack view.
 */
export class TargetDebugSession extends DebugSession {
  private target?: Target;
  constructor(private readonly opts: TargetSessionOptions) {
    super();
  }

  protected initializeRequest(response: DebugProtocol.InitializeResponse): void {
    response.body = { supportsConfigurationDoneRequest: true, supportsRestartRequest: true, supportsTerminateRequest: true };
    this.sendResponse(response);
  }

  private async connectTarget(response: DebugProtocol.Response, args: any) {
    try {
      this.target = await this.opts.connect(args, (m) => this.sendEvent(new OutputEvent(m + "\n", "console")));
      this.target.on("exit", (reason: string) => {
        this.sendEvent(new OutputEvent(`Debugger connection lost: ${reason}\n`, "stderr"));
        this.sendEvent(new TerminatedEvent());
      });
      this.sendResponse(response);
      this.sendEvent(new InitializedEvent());
    } catch (e) {
      this.sendErrorResponse(response, { id: 1, format: (e as Error).message, showUser: true });
      this.sendEvent(new TerminatedEvent());
    }
  }

  protected launchRequest(response: DebugProtocol.LaunchResponse, args: any) {
    void this.connectTarget(response, args);
  }

  protected attachRequest(response: DebugProtocol.AttachResponse, args: any) {
    void this.connectTarget(response, { ...args, __attach: true });
  }

  protected threadsRequest(response: DebugProtocol.ThreadsResponse): void {
    response.body = { threads: [] };
    this.sendResponse(response);
  }

  protected async restartRequest(response: DebugProtocol.RestartResponse) {
    try {
      await this.opts.restartAll();
      this.sendResponse(response);
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  protected async disconnectRequest(response: DebugProtocol.DisconnectResponse) {
    await this.opts.disconnect();
    this.sendResponse(response);
  }

  protected async terminateRequest(response: DebugProtocol.TerminateResponse) {
    await this.opts.disconnect();
    this.sendResponse(response);
    this.sendEvent(new TerminatedEvent());
  }
}
