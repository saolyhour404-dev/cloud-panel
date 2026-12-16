import { PassThrough } from 'node:stream';
import type WebSocket from 'ws';
import type { AgentConfig } from './config.js';
import type { DockerService } from './docker.js';
import { errorMessage } from './errors.js';

type ClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' };

export type TerminalMode = 'shell' | 'console';

/**
 * Bridges one authenticated browser WebSocket (proxied by the API gateway) to a
 * Docker exec shell or to the main process console of a game container.
 */
export class TerminalSession {
  private stream: (NodeJS.ReadWriteStream & { destroy?: () => void }) | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private maxTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private exec: { resize: (opts: { h: number; w: number }) => Promise<unknown> } | null = null;
  private pendingInput: string[] = [];

  constructor(
    private readonly ws: WebSocket,
    private readonly dockerService: DockerService,
    private readonly config: AgentConfig,
    private readonly containerName: string,
    private readonly mode: TerminalMode,
  ) {
    // Register listeners in the constructor (synchronously on upgrade) so early
    // input frames sent before Docker exec setup completes are buffered, not lost.
    ws.on('message', (raw) => this.onMessage(raw.toString()));
    ws.on('close', () => this.cleanup());
    ws.on('error', () => this.cleanup());
  }

  async start(): Promise<void> {
    try {
      const info = await this.dockerService.inspect(this.containerName);
      if (this.closed) return;
      if (!info.State?.Running) {
        this.fail('container_not_running', 'The container is not running. Start it before opening a console.');
        return;
      }
      const container = this.dockerService.docker.getContainer(info.Id);

      this.resetIdle();
      this.maxTimer = setTimeout(() => this.timeout(), this.config.terminalMaxDurationMs);

      if (this.mode === 'console') {
        const tty = Boolean(info.Config?.Tty);
        const stream = (await container.attach({
          stream: true,
          stdin: true,
          stdout: true,
          stderr: true,
          hijack: true,
        })) as NodeJS.ReadWriteStream;
        if (this.closed) {
          (stream as unknown as { destroy?: () => void }).destroy?.();
          return;
        }
        this.stream = stream as NodeJS.ReadWriteStream & { destroy?: () => void };
        if (tty) {
          this.pipeOutput(stream);
        } else {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          stdout.on('data', (chunk: Buffer) => {
            this.resetIdle();
            this.sendOutput(chunk.toString('utf8'));
          });
          stderr.on('data', (chunk: Buffer) => {
            this.resetIdle();
            this.sendOutput(chunk.toString('utf8'));
          });
          stream.on('end', () => this.exit(0));
          stream.on('close', () => this.exit(0));
          stream.on('error', (error: Error) => this.fail('stream_error', error.message));
          this.dockerService.docker.modem.demuxStream(stream, stdout, stderr);
        }
        this.flushPendingInput();
        this.send({ type: 'ready', mode: this.mode, container: this.containerName });
      } else {
        const exec = await container.exec({
          Cmd: ['/bin/sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'],
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: true,
          Env: ['TERM=xterm-256color', 'COLORTERM=truecolor'],
        });
        const stream = (await exec.start({ hijack: true, stdin: true, Tty: true })) as NodeJS.ReadWriteStream;
        if (this.closed) {
          (stream as unknown as { destroy?: () => void }).destroy?.();
          return;
        }
        this.exec = exec as unknown as TerminalSession['exec'];
        this.stream = stream as NodeJS.ReadWriteStream & { destroy?: () => void };
        this.pipeOutput(stream);
        await this.resize(120, 32);
        this.flushPendingInput();
        this.send({ type: 'ready', mode: this.mode, container: this.containerName });
      }
    } catch (error) {
      this.fail('terminal_failed', errorMessage(error));
    }
  }

  private pipeOutput(stream: NodeJS.ReadableStream): void {
    stream.on('data', (chunk: Buffer | string) => {
      this.resetIdle();
      this.sendOutput(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    stream.on('end', () => this.exit(0));
    stream.on('close', () => this.exit(0));
    stream.on('error', (error: Error) => this.fail('stream_error', error.message));
  }

  private onMessage(raw: string): void {
    if (this.closed) return;
    this.resetIdle();
    let message: ClientMessage;
    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send({ type: 'error', code: 'invalid_message', message: 'Messages must be JSON' });
      return;
    }
    if (message.type === 'input' && typeof message.data === 'string') {
      if (message.data.length > 65536) return;
      if (this.stream) {
        this.stream.write(message.data);
      } else if (this.pendingInput.length < 64) {
        // The shell/attach stream may still be starting; replay early keystrokes once ready.
        this.pendingInput.push(message.data);
      }
    } else if (message.type === 'resize') {
      const cols = Math.min(Math.max(Math.floor(Number(message.cols) || 80), 20), 400);
      const rows = Math.min(Math.max(Math.floor(Number(message.rows) || 24), 5), 200);
      void this.resize(cols, rows);
    } else if (message.type === 'ping') {
      this.send({ type: 'pong' });
    }
  }

  private flushPendingInput(): void {
    if (!this.stream || this.pendingInput.length === 0) return;
    const pending = this.pendingInput;
    this.pendingInput = [];
    for (const data of pending) this.stream.write(data);
  }

  private async resize(cols: number, rows: number): Promise<void> {
    if (!this.exec) return;
    try {
      // Docker's resize API names rows "h" and columns "w".
      await this.exec.resize({ h: rows, w: cols });
    } catch {
      // Resizing can fail for stopped containers or non-TTY processes; surface as a warning.
      this.send({ type: 'warning', code: 'resize_failed', message: 'Terminal resize was rejected by Docker' });
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(payload));
  }

  private sendOutput(data: string): void {
    this.send({ type: 'output', data });
  }

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.timeout(), this.config.terminalIdleTimeoutMs);
  }

  private timeout(): void {
    this.send({ type: 'error', code: 'session_timeout', message: 'Session closed after inactivity or maximum duration.' });
    this.cleanup();
    try {
      this.ws.close(4001, 'Session timeout');
    } catch {
      // ignore
    }
  }

  private exit(code: number): void {
    if (this.closed) return;
    this.send({ type: 'exit', code });
    this.cleanup();
    try {
      this.ws.close(1000, 'Process exited');
    } catch {
      // ignore
    }
  }

  private fail(code: string, message: string): void {
    this.send({ type: 'error', code, message });
    this.cleanup();
    try {
      this.ws.close(1011, 'Terminal error');
    } catch {
      // ignore
    }
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.idleTimer = null;
    this.maxTimer = null;
    try {
      this.stream?.destroy?.();
    } catch {
      // ignore
    }
    this.stream = null;
    this.exec = null;
  }
}
