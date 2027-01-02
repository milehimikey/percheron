/**
 * SandboxAdapter: one sandbox per node. The repository is cloned inside it,
 * the agent runs inside it, and check commands run inside it, so the files a
 * check sees are the files the agent wrote. Nothing of the node lives on the
 * controller's machine except the evidence copied out.
 *
 * What the sandbox is (a container here, a hosted microVM elsewhere) is the
 * driver's business. A driver is three methods; everything else is built from
 * `exec`, which is why adding a provider is small.
 *
 * Guarantees, and where each is enforced:
 *  - Idempotent createTask: the task's record lives in the sandbox, keyed by
 *    the hash of the idempotency key. Any controller that can reach the
 *    sandbox finds it; none starts the task twice.
 *  - Limits: the dollar and turn caps are the headless flags, checked by a
 *    process inside the sandbox. The wall clock is checked from outside, by
 *    this adapter, which kills the process at the deadline.
 *  - Credentials: the token that can push is used only by this adapter's own
 *    git commands. It is not in the agent's environment and not in the
 *    repository's config. The agent commits; the adapter pushes.
 *  - Confinement: the sandbox itself. The agent has no path to the
 *    controller's machine.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import type { Adapter, AdapterInfo, ExecResult, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { Artifact, ArtifactKind, ExitKind } from "../contracts/core.js";
import { agentPrompt, headlessArgs, parseHeadlessResult, READ_ONLY_TOOLS } from "./headless.js";
import { sandboxGuarantees } from "./declared.js";

export interface SandboxExecOptions {
  cwd?: string;
  /** Set for this one command only. */
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface SandboxDriver {
  readonly id: string;
  /** Make sure a sandbox with this name exists and is running. Idempotent. */
  ensure(name: string, opts: { image: string }): Promise<void>;
  exec(name: string, argv: string[], opts?: SandboxExecOptions): Promise<ExecResult>;
  /** Destroy the sandbox and everything in it. */
  remove(name: string): Promise<void>;
  /** End commands this process is waiting on. Sandboxes and the agents in them are left alone. */
  shutdown?(): Promise<void>;
}

export interface SandboxAdapterConfig {
  driver: SandboxDriver;
  /** The image a sandbox starts from: git, the agent CLI, and the project's toolchain. */
  image: string;
  /** Clone URL, as seen from inside a sandbox. */
  repo: string;
  /** Sandbox names are `<namePrefix>-<nodeKey>`. Use the engagement name. */
  namePrefix: string;
  /** Where evidence copied out of sandboxes is kept, on the controller's machine. */
  stateDir: string;
  /** A token that can clone and push the repository. Used by the adapter's git commands only. */
  gitToken?: string;
  /** The agent CLI inside the sandbox. Default `["claude"]`. */
  agentCommand?: string[];
  /** Given to the agent process and nothing else: its model credential. */
  agentEnv?: Record<string, string>;
  /** Given to check commands and nothing else. */
  execEnv?: Record<string, string>;
  defaultModel?: string;
  readOnlyTools?: string[];
  writeTools?: string[];
  maxConcurrentTasks?: number;
  /** Leave a node's sandbox running after the node is done. Default false: it is destroyed. */
  keepWhenDone?: boolean;
  /** The forge's API, for opening pull requests. Default `https://api.github.com`. */
  apiBase?: string;
  /** For tests. Default: the global `fetch`. */
  fetch?: typeof fetch;
}

/** `owner/name` of a GitHub clone URL, or null for any other remote. */
export function githubRepoOf(cloneUrl: string): string | null {
  const m = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(cloneUrl.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Fixed places inside every sandbox. */
const WORK = "/workspace/repo";
const HOME = "/percheron";

interface TaskRecord {
  id: string;
  idempotencyKey: string;
  nodeKey: string;
  role: string;
  readOnly: boolean;
  produces: ArtifactKind[];
  /** In the sandbox. */
  artifactsDir: string;
  startedAt: string;
  limits?: TaskRequest["limits"];
  deadlineAt?: string;
  killedFor?: "timeout";
  /** For a read-only task: the commit and `git status --porcelain` of the repository when it began, to compare when it ends. */
  statusBefore?: string;
  headBefore?: string;
  result?: TaskResult;
}

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-");

/** Answers git's credential prompt from an environment variable, so the token is never written anywhere. */
const CREDENTIAL_HELPER = '!f() { echo username=x-access-token; echo "password=$PERCHERON_GIT_TOKEN"; }; f';

export class SandboxAdapter implements Adapter {
  constructor(private readonly cfg: SandboxAdapterConfig) {}

  info(): AdapterInfo {
    return {
      id: "sandbox",
      version: "0.1.0",
      observation: ["poll"],
      workspaceKinds: ["container"],
      maxConcurrentTasks: this.cfg.maxConcurrentTasks ?? 4,
      releaseWhenDone: !this.cfg.keepWhenDone,
      guarantees: sandboxGuarantees({ readOnlyTools: this.cfg.readOnlyTools }),
    };
  }

  private name(nodeKey: string): string {
    return slug(`${this.cfg.namePrefix}-${nodeKey}`);
  }

  private async sh(nodeKey: string, script: string, opts: SandboxExecOptions = {}): Promise<ExecResult> {
    return this.cfg.driver.exec(this.name(nodeKey), ["sh", "-c", script], opts);
  }

  /** A git command that may talk to the remote. The token rides in this command's environment only. */
  private async git(nodeKey: string, args: string[], cwd?: string): Promise<ExecResult> {
    const token = this.cfg.gitToken;
    return this.cfg.driver.exec(
      this.name(nodeKey),
      ["git", ...(token ? ["-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`] : []), ...args],
      { ...(cwd ? { cwd } : {}), ...(token ? { env: { PERCHERON_GIT_TOKEN: token } } : {}), timeoutMs: 300_000 },
    );
  }

  async provisionWorkspace(nodeKey: string, opts?: { branch?: string; base?: string }): Promise<WorkspaceRef> {
    await this.cfg.driver.ensure(this.name(nodeKey), { image: this.cfg.image });
    const ws: WorkspaceRef = { id: nodeKey, kind: "container", location: WORK };
    if ((await this.sh(nodeKey, `test -d ${WORK}/.git`)).exitCode === 0) return ws;

    await this.sh(nodeKey, `mkdir -p ${HOME}/tasks ${HOME}/briefs ${HOME}/evidence /workspace`);
    const cloned = await this.git(nodeKey, ["clone", "--quiet", this.cfg.repo, WORK]);
    if (cloned.exitCode !== 0) throw new Error(`sandbox: could not clone ${this.cfg.repo} for ${nodeKey}: ${cloned.stderr.trim().slice(0, 400)}`);
    const branch = opts?.branch ?? `impl/${nodeKey}`;
    const base = opts?.base ?? "main";
    // A branch someone already pushed for this node is continued; otherwise it is cut from the base.
    const remoteBase = base.startsWith("origin/") ? base : `origin/${base}`;
    const cut = await this.sh(
      nodeKey,
      `git config user.name percheron && git config user.email percheron@localhost && ` +
        `if git rev-parse -q --verify "origin/$B" >/dev/null; then git checkout -q -b "$B" "origin/$B"; ` +
        `elif git rev-parse -q --verify "$R" >/dev/null; then git checkout -q -b "$B" "$R"; else git checkout -q -b "$B" "$BASE"; fi`,
      { cwd: WORK, env: { B: branch, R: remoteBase, BASE: base } },
    );
    if (cut.exitCode !== 0) throw new Error(`sandbox: could not create branch ${branch} from ${base} for ${nodeKey}: ${cut.stderr.trim().slice(0, 400)}`);
    return ws;
  }

  async releaseWorkspace(ws: WorkspaceRef): Promise<void> {
    await this.cfg.driver.remove(this.name(ws.id));
  }

  /** A task id names its node, so any controller can find the sandbox from the id alone. */
  private taskId(request: TaskRequest): string {
    return `${request.context.key}:${sha(request.idempotencyKey).slice(0, 16)}`;
  }

  private parts(taskId: string): { nodeKey: string; dir: string } {
    const at = taskId.lastIndexOf(":");
    if (at < 0) throw new Error(`sandbox: malformed task id ${taskId}`);
    return { nodeKey: taskId.slice(0, at), dir: `${HOME}/tasks/${taskId.slice(at + 1)}` };
  }

  private async readRecord(taskId: string): Promise<TaskRecord | null> {
    const { nodeKey, dir } = this.parts(taskId);
    const res = await this.sh(nodeKey, `cat ${dir}/record.json 2>/dev/null`);
    if (res.exitCode !== 0 || !res.stdout.trim()) return null;
    try {
      return JSON.parse(res.stdout) as TaskRecord;
    } catch {
      return null;
    }
  }

  private async writeRecord(record: TaskRecord): Promise<void> {
    const { nodeKey, dir } = this.parts(record.id);
    const res = await this.sh(nodeKey, `mkdir -p ${dir} && cat > ${dir}/record.json.tmp && mv ${dir}/record.json.tmp ${dir}/record.json`, { stdin: JSON.stringify(record, null, 2) });
    if (res.exitCode !== 0) throw new Error(`sandbox: could not write the record of task ${record.id}: ${res.stderr.trim()}`);
  }

  /**
   * A file the controller points the agent at by an absolute path on the
   * controller's machine (a role contract, a goal-spec, decisions in force)
   * is copied into the sandbox and the path rewritten. A relative path is a
   * file in the repository and is left as it is.
   */
  private async carry(nodeKey: string, ref: string): Promise<string> {
    if (!isAbsolute(ref)) return ref;
    let content: Buffer;
    try {
      content = await readFile(ref);
    } catch {
      return ref; // not on this machine: perhaps already a path inside the sandbox
    }
    const dest = `${HOME}/briefs/${sha(content).slice(0, 8)}-${basename(ref).replace(/[^\w.-]/g, "_")}`;
    const res = await this.sh(nodeKey, `mkdir -p ${HOME}/briefs && cat > ${dest}`, { stdin: content.toString("utf8") });
    if (res.exitCode !== 0) throw new Error(`sandbox: could not copy ${ref} into the sandbox of ${nodeKey}: ${res.stderr.trim()}`);
    return dest;
  }

  async createTask(request: TaskRequest): Promise<TaskRef> {
    const id = this.taskId(request);
    const ref: TaskRef = { adapterId: "sandbox", id };
    if (await this.readRecord(id)) return ref;

    const nodeKey = request.context.key;
    const { dir } = this.parts(id);
    const artifactsDir = `${HOME}/evidence/${slug(request.role)}-${sha(request.idempotencyKey).slice(0, 8)}`;
    const carried: TaskRequest = {
      ...request,
      contractRef: await this.carry(nodeKey, request.contractRef),
      context: { ...request.context, briefRefs: await Promise.all(request.context.briefRefs.map((r) => this.carry(nodeKey, r))) },
    };
    const tools = request.readOnly ? (this.cfg.readOnlyTools ?? READ_ONLY_TOOLS) : (this.cfg.writeTools ?? ["Read", "Write", "Edit", "Bash", "Grep", "Glob"]);
    const model = request.model ?? this.cfg.defaultModel;
    const args = headlessArgs(carried, { prompt: agentPrompt(carried, artifactsDir), tools, artifactsDir, ...(model ? { model } : {}) });

    const startedAt = new Date();
    const record: TaskRecord = {
      id,
      idempotencyKey: request.idempotencyKey,
      nodeKey,
      role: request.role,
      readOnly: !!request.readOnly,
      produces: request.produces,
      artifactsDir,
      startedAt: startedAt.toISOString(),
      ...(request.limits ? { limits: request.limits } : {}),
      ...(request.limits?.timeoutMs !== undefined ? { deadlineAt: new Date(startedAt.getTime() + request.limits.timeoutMs).toISOString() } : {}),
    };
    // A read-only task may run the git commands that only look. What it must not do is checked, not trusted:
    // the repository's status is noted now and compared when the task ends.
    if (request.readOnly) {
      const status = await this.sh(nodeKey, `cd ${WORK} && git status --porcelain`);
      const head = await this.sh(nodeKey, `cd ${WORK} && git rev-parse HEAD`);
      if (status.exitCode === 0 && head.exitCode === 0) {
        record.statusBefore = status.stdout;
        record.headBefore = head.stdout.trim();
      }
    }
    // The record goes first: a controller that dies after this line and before the launch finds
    // a task with no process and reports it failed, which is true, instead of launching it twice.
    await this.writeRecord(record);
    const launch = await this.cfg.driver.exec(
      this.name(nodeKey),
      ["sh", "-c", `mkdir -p "$A" && cd ${WORK} && (setsid nohup "$@" > "$D/stdout.json" 2> "$D/stderr.log" < /dev/null & echo $! > "$D/pid")`, "agent", ...(this.cfg.agentCommand ?? ["claude"]), ...args],
      { env: { ...(this.cfg.agentEnv ?? {}), A: artifactsDir, D: dir } },
    );
    if (launch.exitCode !== 0) throw new Error(`sandbox: could not start the agent for ${nodeKey}: ${launch.stderr.trim().slice(0, 400)}`);
    return ref;
  }

  async status(ref: TaskRef): Promise<TaskStatus> {
    const record = await this.readRecord(ref.id);
    if (!record) throw new Error(`sandbox: unknown task ${ref.id}`);
    if (record.result) return { state: "exited", result: record.result };
    const { nodeKey, dir } = this.parts(ref.id);
    // Alive means a process that is not a zombie: a killed agent whose parent never collects it still answers `kill -0`.
    const running = (await this.sh(nodeKey, `p="$(cat ${dir}/pid 2>/dev/null)"; [ -n "$p" ] && [ -r "/proc/$p/stat" ] && ! grep -Eq '^[0-9]+ \\(.*\\) Z' "/proc/$p/stat"`)).exitCode === 0;

    // The wall clock is enforced from here, outside the sandbox.
    if (running && record.deadlineAt && !record.killedFor && Date.now() > Date.parse(record.deadlineAt)) {
      await this.kill(nodeKey, dir);
      record.killedFor = "timeout";
      await this.writeRecord(record);
      return { state: "running" };
    }

    const raw = (await this.sh(nodeKey, `cat ${dir}/stdout.json 2>/dev/null`)).stdout;
    const parsed = parseHeadlessResult(raw, record.limits);
    if (!parsed && running) return { state: "running" };

    const local = join(this.cfg.stateDir, "evidence", nodeKey, basename(record.artifactsDir));
    await mkdir(local, { recursive: true });
    const transcriptRef = join(local, "stdout.json");
    await writeFile(transcriptRef, raw);
    let result: TaskResult;
    if (!parsed) {
      // No process and no readable result: indeterminate, said plainly, or a deadline kill, which is a named limit.
      result = {
        exit: "failed",
        artifacts: [],
        spend: {},
        transcriptRef,
        ...(record.killedFor === "timeout" ? { violations: [`timeout: killed after exceeding ${record.limits?.timeoutMs}ms`] } : {}),
      };
    } else {
      const artifacts: Artifact[] = [];
      for (const kind of record.produces) {
        const got = await this.sh(nodeKey, `cat "${record.artifactsDir}/${kind}.md"`);
        if (got.exitCode !== 0) continue; // missing: the controller compares against `produces` and refuses
        const file = join(local, `${kind}.md`);
        await writeFile(file, got.stdout);
        artifacts.push({ kind, ref: file, sha256: sha(got.stdout) });
      }
      result = {
        exit: parsed.exit, artifacts, spend: parsed.spend, transcriptRef,
        ...(parsed.turns !== undefined ? { turns: parsed.turns } : {}),
        ...(parsed.violations?.length ? { violations: parsed.violations } : {}),
        ...(parsed.summary ? { summary: parsed.summary } : {}),
      };
    }

    // Delivery is the adapter's: what the agent committed is pushed with a credential the agent never held.
    const violations = [...(result.violations ?? [])];
    if (record.readOnly && record.statusBefore !== undefined && record.headBefore) {
      const status = await this.sh(nodeKey, `cd ${WORK} && git status --porcelain`);
      const head = (await this.sh(nodeKey, `cd ${WORK} && git rev-parse HEAD`)).stdout.trim();
      const committed = head !== "" && head !== record.headBefore;
      if (committed || (status.exitCode === 0 && status.stdout !== record.statusBefore)) {
        const before = record.statusBefore.split("\n");
        const changed = status.stdout.split("\n").filter((l) => l && !before.includes(l)).slice(0, 10);
        violations.push(
          `read-only-write: a read-only task changed the repository: ${[...(committed ? [`committed ${head.slice(0, 12)}`] : []), ...changed].join("; ") || "status differs"}`,
        );
        // The repository was clean when the task began, so what is there now beyond that commit is the task's: put it back.
        // Where it was not clean, nothing is undone: the adapter cannot tell the task's changes from the ones before it.
        if (record.statusBefore.trim() === "") await this.sh(nodeKey, `cd ${WORK} && git reset -q --hard ${record.headBefore} && git clean -q -fd`);
      }
    }
    if (!record.readOnly) {
      const pushed = await this.git(nodeKey, ["push", "--quiet", "origin", "HEAD"], WORK);
      if (pushed.exitCode !== 0) violations.push(`push-failed: the node's branch could not be pushed: ${pushed.stderr.trim().slice(0, 300)}`);
    }
    // The commit the task left, under the id a forge translator gives the same commit.
    const head = record.readOnly ? null : await this.git(nodeKey, ["rev-parse", "HEAD"], WORK);
    const sha40 = head && head.exitCode === 0 ? head.stdout.trim() : "";
    const forge = githubRepoOf(this.cfg.repo);
    const commit = /^[0-9a-f]{40}$/.test(sha40)
      ? { kind: "commit" as const, id: forge ? `github/${forge}/commit/${sha40}` : `${this.cfg.repo}#${sha40}`, version: sha40 }
      : undefined;
    const final: TaskResult = { ...result, ...(commit ? { commit } : {}), ...(violations.length ? { exit: "failed" as ExitKind, violations } : {}) };
    record.result = final;
    await this.writeRecord(record);
    return { state: "exited", result: final };
  }

  async updateBase(nodeKey: string, request: { branch: string; base: string }): Promise<{ from: string; to: string; merged: boolean; conflicts?: string[] }> {
    await this.cfg.driver.ensure(this.name(nodeKey), { image: this.cfg.image });
    const head = async () => (await this.sh(nodeKey, `cd ${WORK} && git rev-parse HEAD`)).stdout.trim();
    const on = (await this.sh(nodeKey, `cd ${WORK} && git rev-parse --abbrev-ref HEAD`)).stdout.trim();
    if (on !== request.branch) throw new Error(`sandbox: ${nodeKey} is on "${on}", not on its branch "${request.branch}"`);
    const dirty = (await this.sh(nodeKey, `cd ${WORK} && git status --porcelain`)).stdout.trim();
    if (dirty) throw new Error(`sandbox: ${nodeKey} has uncommitted changes; the base is not merged over them:\n${dirty.split("\n").slice(0, 10).join("\n")}`);
    const fetched = await this.git(nodeKey, ["fetch", "--quiet", "origin", request.base], WORK);
    if (fetched.exitCode !== 0) throw new Error(`sandbox: could not fetch ${request.base} for ${nodeKey}: ${fetched.stderr.trim().slice(0, 300)}`);
    const from = await head();
    const merge = await this.cfg.driver.exec(this.name(nodeKey), ["git", "merge", "--no-edit", "--quiet", `origin/${request.base}`], { cwd: WORK });
    if (merge.exitCode !== 0) {
      const conflicts = (await this.sh(nodeKey, `cd ${WORK} && git diff --name-only --diff-filter=U`)).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
      await this.sh(nodeKey, `cd ${WORK} && git merge --abort`);
      return { from, to: from, merged: false, conflicts };
    }
    const to = await head();
    if (to !== from) {
      const pushed = await this.git(nodeKey, ["push", "--quiet", "origin", "HEAD"], WORK);
      if (pushed.exitCode !== 0) throw new Error(`sandbox: merged ${request.base} into ${request.branch} but could not push it: ${pushed.stderr.trim().slice(0, 300)}`);
    }
    return { from, to, merged: true };
  }

  async cancel(ref: TaskRef): Promise<void> {
    const { nodeKey, dir } = this.parts(ref.id);
    await this.kill(nodeKey, dir);
  }

  /**
   * End the agent and everything it started. It was launched as the leader of
   * its own session, so the whole group goes: a shell that is waiting on a
   * child does not act on a signal until the child returns.
   */
  private async kill(nodeKey: string, dir: string): Promise<void> {
    await this.sh(nodeKey, `p="$(cat ${dir}/pid 2>/dev/null)"; [ -n "$p" ] || exit 0; kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; sleep 1; kill -KILL -- "-$p" 2>/dev/null; true`);
  }

  async exec(ws: WorkspaceRef, command: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    if (!command[0]) throw new Error("sandbox: exec needs a command");
    return this.cfg.driver.exec(this.name(ws.id), command, {
      cwd: ws.location,
      ...(this.cfg.execEnv ? { env: this.cfg.execEnv } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  /** Controller artefacts are kept on the controller's machine; `carry` takes one into a sandbox when a task is pointed at it. */
  async recordEvidence(nodeKey: string, name: string, content: string): Promise<string> {
    const dir = join(this.cfg.stateDir, "evidence", nodeKey, "checks");
    await mkdir(dir, { recursive: true });
    const file = join(dir, name.replace(/[^\w.-]/g, "_"));
    await writeFile(file, content);
    return file;
  }

  /**
   * Opened from the controller's process with the same token the adapter
   * pushes with, so no check command and no agent ever holds a credential
   * that can open or merge a pull request.
   */
  async openPullRequest(_nodeKey: string, request: { branch: string; base: string; title: string; body: string }): Promise<string> {
    const repo = githubRepoOf(this.cfg.repo);
    if (!repo) throw new Error(`${this.cfg.repo} is not a GitHub repository; only GitHub pull requests can be opened`);
    if (!this.cfg.gitToken) throw new Error("no git token is configured (adapters.sandbox.gitTokenEnv)");
    const call = this.cfg.fetch ?? fetch;
    const api = `${this.cfg.apiBase ?? "https://api.github.com"}/repos/${repo}/pulls`;
    const headers = { authorization: `Bearer ${this.cfg.gitToken}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "percheron", "x-github-api-version": "2022-11-28" };
    const owner = repo.split("/")[0]!;
    const existing = async (): Promise<string | undefined> => {
      const res = await call(`${api}?state=open&head=${encodeURIComponent(`${owner}:${request.branch}`)}&base=${encodeURIComponent(request.base)}`, { headers });
      if (!res.ok) return undefined;
      const list = (await res.json()) as Array<{ html_url?: string }>;
      return list[0]?.html_url;
    };
    const open = await existing();
    if (open) return open;
    const res = await call(api, { method: "POST", headers, body: JSON.stringify({ title: request.title, head: request.branch, base: request.base, body: request.body }) });
    if (res.ok) {
      const made = (await res.json()) as { html_url?: string };
      if (made.html_url) return made.html_url;
    }
    // Two controllers reaching the gate together: the second create is refused because the first one won.
    const raced = res.status === 422 ? await existing() : undefined;
    if (raced) return raced;
    const said = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`GitHub answered ${res.status} to opening a pull request from ${request.branch} into ${request.base}${said ? `: ${said}` : ""}`);
  }

  async shutdown(): Promise<void> {
    await this.cfg.driver.shutdown?.();
  }
}
