import { findExecutable, resolveSpawnCommand } from "@baocode/kernel-sdk";

export type PiRecord = Record<string, any>;

export function findPi(env: Record<string, string | undefined>, configured?: unknown): string | null {
  return findExecutable("pi", {
    env,
    configuredPath: typeof configured === "string" ? configured : undefined,
  });
}

/** Ends `pid` and everything it started. */
function killTree(proc: Bun.Subprocess): void {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/pid", String(proc.pid), "/t", "/f"], { stdout: "ignore", stderr: "ignore" });
  } else {
    proc.kill("SIGKILL");
  }
}

/** One `pi --mode rpc` process: LF-framed JSON both ways. */
export class PiProcess {
  private proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private waiting = new Map<string, { resolve(data: any): void; reject(e: Error): void }>();
  private nextId = 0;
  private stderr = "";
  alive = true;
  onRecord: (record: PiRecord) => void = () => {};
  /** Settles with the error that describes the exit. */
  readonly exited: Promise<Error>;

  constructor(executable: string, args: string[], cwd: string, env: Record<string, string>) {
    const spawn = resolveSpawnCommand(executable, args, { env });
    this.proc = Bun.spawn([spawn.command, ...spawn.args], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const reading = this.read();
    void this.readErrors();
    this.exited = this.proc.exited.then(async (code) => {
      await Promise.race([reading, Bun.sleep(500)]);
      this.alive = false;
      const error = new Error(`pi exited (code ${code}). ${this.stderr.trim().slice(-800)}`.trim());
      for (const request of this.waiting.values()) request.reject(error);
      this.waiting.clear();
      return error;
    });
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of this.proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let record: PiRecord;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const request = record.type === "response" ? this.waiting.get(record.id) : undefined;
        if (request) {
          this.waiting.delete(record.id);
          if (record.success) request.resolve(record.data);
          else request.reject(new Error(String(record.error)));
        } else {
          this.onRecord(record);
        }
      }
    }
  }

  private async readErrors(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of this.proc.stderr) {
      this.stderr = (this.stderr + decoder.decode(chunk, { stream: true })).slice(-4000);
    }
  }

  write(record: PiRecord): void {
    if (!this.alive) return;
    this.proc.stdin.write(JSON.stringify(record) + "\n");
    this.proc.stdin.flush();
  }

  request(command: PiRecord, timeoutMs = 30_000): Promise<any> {
    if (!this.alive) return Promise.reject(new Error("pi is not running."));
    const id = `bao-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`pi did not answer ${command.type}.`));
      }, timeoutMs);
      this.waiting.set(id, {
        resolve: (data) => (clearTimeout(timer), resolve(data)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.write({ ...command, id });
    });
  }

  kill(): void {
    if (this.alive) killTree(this.proc);
  }

  /** Stdin EOF, then the process tree is killed if pi has not left. */
  async close(graceMs = 3000): Promise<void> {
    if (!this.alive) return;
    try {
      await this.proc.stdin.end();
    } catch {
      // Already closed.
    }
    if (await Promise.race([this.exited.then(() => false), Bun.sleep(graceMs).then(() => true)])) {
      this.kill();
      await this.exited;
    }
  }
}
