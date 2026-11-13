/**
 * DockerDriver: sandboxes as containers on this machine. The first driver
 * behind the sandbox adapter; a hosted provider is another class with the same
 * three methods.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

import type { ExecResult } from "../contracts/adapter.js";
import type { SandboxDriver, SandboxExecOptions } from "./sandbox.js";

export interface DockerDriverConfig {
  dockerBin?: string; // default "docker"
  /** `host:container[:ro]` bind mounts given to every sandbox. For a local origin repository or a tool cache. */
  mounts?: string[];
  /** Passed to `docker run`, e.g. ["--memory", "4g", "--cpus", "2"]. */
  runArgs?: string[];
}

export class DockerDriver implements SandboxDriver {
  readonly id = "docker";
  private readonly bin: string;
  private readonly children = new Set<ChildProcess>();

  constructor(private readonly cfg: DockerDriverConfig = {}) {
    this.bin = cfg.dockerBin ?? "docker";
  }

  async ensure(name: string, opts: { image: string }): Promise<void> {
    const state = await this.run(["inspect", "-f", "{{.State.Running}}", name]);
    if (state.exitCode === 0 && state.stdout.trim() === "true") return;
    if (state.exitCode === 0) {
      const started = await this.run(["start", name]);
      if (started.exitCode !== 0) throw new Error(`docker: could not start ${name}: ${started.stderr.trim()}`);
      return;
    }
    // The image's own entrypoint is replaced: a sandbox idles until it is told to do something.
    const created = await this.run([
      // --init: a small init as process 1, so processes the adapter kills are collected and do not linger as zombies.
      "run", "-d", "--init", "--name", name, "--label", "percheron.sandbox=1",
      ...(this.cfg.mounts ?? []).flatMap((m) => ["-v", m]),
      ...(this.cfg.runArgs ?? []),
      "--entrypoint", "sleep", opts.image, "infinity",
    ]);
    if (created.exitCode !== 0) throw new Error(`docker: could not create ${name} from ${opts.image}: ${created.stderr.trim()}`);
  }

  async exec(name: string, argv: string[], opts: SandboxExecOptions = {}): Promise<ExecResult> {
    return this.run(
      [
        "exec",
        ...(opts.stdin !== undefined ? ["-i"] : []),
        ...(opts.cwd ? ["-w", opts.cwd] : []),
        // Names only: the values travel in this process's environment, not on a command line another user could read.
        ...Object.keys(opts.env ?? {}).flatMap((k) => ["-e", k]),
        name,
        ...argv,
      ],
      opts,
    );
  }

  async remove(name: string): Promise<void> {
    await this.run(["rm", "-f", name]);
  }

  async shutdown(): Promise<void> {
    for (const child of this.children) child.kill("SIGTERM");
    this.children.clear();
  }

  private run(args: string[], opts: SandboxExecOptions = {}): Promise<ExecResult> {
    const started = Date.now();
    return new Promise((resolve) => {
      const child = spawn(this.bin, args, { env: { ...process.env, ...(opts.env ?? {}) }, stdio: ["pipe", "pipe", "pipe"] });
      this.children.add(child);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs) : undefined;
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        this.children.delete(child);
        resolve({ exitCode: 127, stdout, stderr: `${stderr}${err.message}`, durationMs: Date.now() - started });
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        this.children.delete(child);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout,
          stderr: timedOut ? `${stderr}\ntimed out after ${opts.timeoutMs}ms` : stderr,
          durationMs: Date.now() - started,
        });
      });
      child.stdin.on("error", () => { /* the command may not read its input */ });
      child.stdin.end(opts.stdin ?? "");
    });
  }
}
