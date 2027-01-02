/**
 * Runtime wiring: engagement.yaml → a live Controller.
 *
 * Providers, adapters and observers are CODE registered by id; the spec only
 * names and configures them (spec-format principle). v0.2 registry:
 *   providers: em, workplan · adapters: local-subagent, sandbox, t3 · observers: git-merged
 *
 * Paths: relative paths in the spec were resolved against the spec's directory
 * by the loader; the provider's `work.config` is opaque, so `run` chdirs to the
 * spec directory before touching the provider — a `model: ../toolshed.em`
 * resolves the same way everywhere. Check-step commands run in the node's
 * WORKSPACE (adapter-located), so paths there are workspace-relative.
 */

import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { LocalSubagentAdapter } from "./adapters/local-subagent.js";
import type { LocalSubagentConfig } from "./adapters/local-subagent.js";
import { SandboxAdapter } from "./adapters/sandbox.js";
import { DockerDriver } from "./adapters/sandbox-docker.js";
import { T3Adapter } from "./adapters/t3.js";
import type { Adapter } from "./contracts/adapter.js";
import type { AcceptanceObserver, UpstreamSource } from "./contracts/ledger.js";
import type { Provider } from "./contracts/provider.js";
import { Controller } from "./controller/controller.js";
import { FileLedger } from "./controller/file-ledger.js";
import { RemoteFacts, RemoteLedger } from "./controller/remote-ledger.js";
import { GraphPrecedents } from "./graph.js";
import type { Ledger } from "./contracts/ledger.js";
import { loadSpecFile } from "./controller/spec-loader.js";
import { WorkplanProvider } from "./providers/workplan.js";
import type { SpecIssue } from "./controller/spec-loader.js";
import type { EngagementSpec } from "./controller/spec.js";
import { BUILT_IN_GATES, isBuiltInGate } from "./controller/spec.js";
import { GitMergedObserver } from "./observers/git-merged.js";
import { PrMergedObserver } from "./observers/pr-merged.js";
import { EmProvider } from "./providers/em.js";
import { webhookNotifier } from "./controller/notify.js";

export interface Runtime {
  spec: EngagementSpec;
  specDir: string;
  warnings: SpecIssue[];
  controller: Controller;
  /** The adapters the roles bind to, by id. */
  adapters: Record<string, Adapter>;
  ledgerPath: string;
  /** The ledger itself, file or remote. Read it through this, not through `ledgerPath`. */
  ledger: Ledger;
  repoRoot: string;
  stateDir: string;
  /** The earlier engagements this one builds on: name and spec file. */
  upstream: Array<{ engagement: string; specFile: string }>;
}

const LOCAL_ADAPTER_KEYS = ["repoRoot", "stateDir", "claudeBin", "defaultModel", "maxConcurrentTasks", "confine", "readOnlyTools", "writeTools"] as const;

function gitToplevel(dir: string): string {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).trim();
}

function providerFor(spec: EngagementSpec): Provider<unknown> {
  switch (spec.work.provider) {
    case "em":
      return new EmProvider() as Provider<unknown>;
    case "workplan":
      return new WorkplanProvider() as Provider<unknown>;
    default:
      throw new Error(`run: no provider registered for "${spec.work.provider}" (known: em, workplan)`);
  }
}

/** Where an engagement keeps its state: the last adapter's `stateDir`, or `.percheron` at the repo root. */
function stateDirOf(spec: EngagementSpec, specDir: string): string {
  const rel = (p: unknown) => (typeof p === "string" ? (isAbsolute(p) ? p : resolve(specDir, p)) : undefined);
  let stateDir: string | undefined;
  for (const id of new Set(Object.values(spec.roles).map((r) => r.adapter))) {
    const cfg = (spec.adapters?.[id] ?? {}) as Record<string, unknown>;
    stateDir = rel(cfg["stateDir"]) ?? join(rel(cfg["repoRoot"]) ?? gitToplevel(specDir), ".percheron");
  }
  if (!stateDir) throw new Error(`run: ${spec.name} binds no adapter`);
  return stateDir;
}

/** An engagement's ledger: the service its spec names, or the file in its state directory. */
function ledgerOf(spec: EngagementSpec, stateDir: string): Ledger {
  return spec.ledger ? new RemoteLedger(spec.ledger.remote, spec.name) : new FileLedger(join(stateDir, `ledger-${spec.name}.json`));
}

/**
 * An earlier engagement, read through its own spec: its ledger file, and its
 * plan for which nodes still exist. Nothing is written. The plan is derived
 * again when the ledger has moved or half a minute has passed.
 */
async function upstreamSource(entry: NonNullable<EngagementSpec["upstream"]>[number], downstream: string): Promise<UpstreamSource & { specFile: string }> {
  const { spec } = await loadSpecFile(entry.spec);
  if (spec.name === downstream) throw new Error(`run: upstream ${entry.spec} is this engagement (${downstream})`);
  const specDir = dirname(entry.spec);
  const ledger = ledgerOf(spec, stateDirOf(spec, specDir));
  const provider = providerFor(spec);
  let plan: { position: string; at: number; keys: string[] } | undefined;
  return {
    engagement: spec.name,
    specFile: entry.spec,
    decisions: entry.decisions,
    wait: entry.wait,
    load: async () => {
      const { events, nodes, position } = await ledger.load();
      if (!plan || plan.position !== position || Date.now() - plan.at > 30_000) {
        const cwd = process.cwd();
        process.chdir(specDir); // the provider's config is path-bearing, as in buildRuntime
        try {
          const graph = await provider.deriveGraph(provider.parseConfig(spec.work.config));
          plan = { position, at: Date.now(), keys: graph.nodes.map((n) => n.key) };
        } finally {
          process.chdir(cwd);
        }
      }
      return { events, nodes, liveNodes: plan.keys };
    },
  };
}

const SANDBOX_KEYS = [
  "driver", "image", "repo", "repoRoot", "stateDir", "gitTokenEnv", "agentCommand", "agentEnv", "execEnv", "mounts", "runArgs",
  "defaultModel", "readOnlyTools", "writeTools", "maxConcurrentTasks", "keepWhenDone",
] as const;

/**
 * The sandbox adapter from its spec block. Secrets are never written in a
 * spec: `gitTokenEnv`, `agentEnv` and `execEnv` name environment variables of
 * the process running the controller, and the values are read from there.
 */
function sandboxAdapter(cfg: Record<string, unknown>, spec: EngagementSpec, specDir: string): { adapter: Adapter; repoRoot: string; stateDir: string } {
  for (const k of Object.keys(cfg)) {
    if (!(SANDBOX_KEYS as readonly string[]).includes(k)) throw new Error(`run: adapters.sandbox.${k} is not a sandbox option (known: ${SANDBOX_KEYS.join(", ")})`);
  }
  const str = (k: string): string | undefined => (typeof cfg[k] === "string" ? (cfg[k] as string) : undefined);
  const list = (k: string): string[] | undefined => (Array.isArray(cfg[k]) && (cfg[k] as unknown[]).every((x) => typeof x === "string") ? (cfg[k] as string[]) : undefined);
  const rel = (p: string | undefined) => (p === undefined ? undefined : isAbsolute(p) ? p : resolve(specDir, p));
  const driver = str("driver") ?? "docker";
  if (driver !== "docker") throw new Error(`run: adapters.sandbox.driver "${driver}" is not registered (known: docker)`);
  const image = str("image");
  const repo = str("repo");
  if (!image || !repo) throw new Error("run: adapters.sandbox needs `image` (what a sandbox starts from) and `repo` (the clone URL as a sandbox sees it)");
  // The local checkout is only where merges are observed; the work happens in the sandboxes.
  const repoRoot = rel(str("repoRoot")) ?? gitToplevel(specDir);
  const stateDir = rel(str("stateDir")) ?? join(repoRoot, ".percheron");
  const fromEnv = (k: string): Record<string, string> | undefined => {
    const names = list(k);
    if (!names) return undefined;
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = process.env[name];
      if (value === undefined) throw new Error(`run: adapters.sandbox.${k} names ${name}, which is not set in this environment`);
      out[name] = value;
    }
    return out;
  };
  const tokenName = str("gitTokenEnv");
  if (tokenName && process.env[tokenName] === undefined) throw new Error(`run: adapters.sandbox.gitTokenEnv names ${tokenName}, which is not set in this environment`);
  const agentEnv = fromEnv("agentEnv");
  const execEnv = fromEnv("execEnv");
  const mounts = list("mounts")?.map((m) => {
    const [host, ...rest] = m.split(":");
    return [rel(host) ?? host, ...rest].join(":");
  });
  const adapter = new SandboxAdapter({
    driver: new DockerDriver({ ...(mounts ? { mounts } : {}), ...(list("runArgs") ? { runArgs: list("runArgs")! } : {}) }),
    image,
    repo,
    namePrefix: `percheron-${spec.name}`,
    stateDir,
    ...(tokenName ? { gitToken: process.env[tokenName]! } : {}),
    ...(list("agentCommand") ? { agentCommand: list("agentCommand")! } : {}),
    ...(agentEnv ? { agentEnv } : {}),
    ...(execEnv ? { execEnv } : {}),
    ...(str("defaultModel") ? { defaultModel: str("defaultModel")! } : {}),
    ...(list("readOnlyTools") ? { readOnlyTools: list("readOnlyTools")! } : {}),
    ...(list("writeTools") ? { writeTools: list("writeTools")! } : {}),
    ...(typeof cfg["maxConcurrentTasks"] === "number" ? { maxConcurrentTasks: cfg["maxConcurrentTasks"] } : {}),
    ...(cfg["keepWhenDone"] === true ? { keepWhenDone: true } : {}),
  });
  return { adapter, repoRoot, stateDir };
}

const T3_KEYS = ["repoRoot", "stateDir", "t3Bin", "baseDir", "defaultModel", "models", "maxConcurrentTasks", "confine", "launchGraceMs"] as const;

/** The t3 adapter from its spec block: the repository is one T3 project, each node a thread in it. */
function t3Adapter(cfg: Record<string, unknown>, spec: EngagementSpec, specDir: string): { adapter: Adapter; repoRoot: string; stateDir: string } {
  for (const k of Object.keys(cfg)) {
    if (!(T3_KEYS as readonly string[]).includes(k)) throw new Error(`run: adapters.t3.${k} is not a t3 option (known: ${T3_KEYS.join(", ")})`);
  }
  const rel = (p: unknown) => (typeof p === "string" ? (isAbsolute(p) ? p : resolve(specDir, p)) : undefined);
  const repoRoot = rel(cfg["repoRoot"]) ?? gitToplevel(specDir);
  const stateDir = rel(cfg["stateDir"]) ?? join(repoRoot, ".percheron");
  const models = cfg["models"];
  if (models !== undefined && !(typeof models === "object" && models !== null && Object.values(models).every((v) => typeof v === "string"))) {
    throw new Error("run: adapters.t3.models maps an alias to `<providerInstanceId>/<model>`, e.g. `{ sonnet: claudeAgent/claude-sonnet-5-5 }`");
  }
  const adapter = new T3Adapter({
    repoRoot,
    stateDir,
    engagement: spec.name,
    ...(typeof cfg["t3Bin"] === "string" ? { t3Bin: cfg["t3Bin"] } : {}),
    ...(typeof cfg["baseDir"] === "string" ? { baseDir: rel(cfg["baseDir"])! } : {}),
    ...(typeof cfg["defaultModel"] === "string" ? { defaultModel: cfg["defaultModel"] } : {}),
    ...(models ? { models: models as Record<string, string> } : {}),
    ...(typeof cfg["maxConcurrentTasks"] === "number" ? { maxConcurrentTasks: cfg["maxConcurrentTasks"] } : {}),
    ...(typeof cfg["confine"] === "boolean" ? { confine: cfg["confine"] } : {}),
    ...(typeof cfg["launchGraceMs"] === "number" ? { launchGraceMs: cfg["launchGraceMs"] } : {}),
  });
  return { adapter, repoRoot, stateDir };
}

export async function buildRuntime(
  specFile: string,
  opts: {
    log?: (line: string) => void;
    /**
     * Run a different engagement on this spec's adapters, ledger and state
     * directory: the pipeline self-test's, built from the spec just loaded.
     */
    rewrite?: (spec: EngagementSpec) => { spec: EngagementSpec; provider: Provider<unknown> };
    /**
     * Adapters to build besides those the roles bind to, by id, each from its
     * `adapters.<id>` block: the ones a replay's bindings name. They are built
     * after the roles' own and do not decide the state directory.
     */
    alsoAdapters?: string[];
  } = {},
): Promise<Runtime> {
  const abs = resolve(specFile);
  const specDir = dirname(abs);
  const loaded = await loadSpecFile(abs);
  const rewritten = opts.rewrite?.(loaded.spec);
  const spec = rewritten?.spec ?? loaded.spec;
  const warnings = loaded.warnings;
  const log = opts.log ?? ((l: string) => process.stderr.write(`[percheron ${new Date().toISOString().slice(11, 19)}] ${l}\n`));

  const provider = rewritten?.provider ?? providerFor(spec);
  const upstream: Array<UpstreamSource & { specFile: string }> = [];
  for (const entry of spec.upstream ?? []) upstream.push(await upstreamSource(entry, spec.name));
  // The provider's config is opaque and path-bearing: resolve it where the spec lives.
  process.chdir(specDir);

  // Adapter registry — one instance per adapter id the roles bind to.
  const adapters: Record<string, Adapter> = {};
  let repoRoot: string | undefined;
  let stateDir: string | undefined;
  const bound = new Set(Object.values(spec.roles).map((r) => r.adapter));
  let own: { repoRoot: string | undefined; stateDir: string | undefined } | undefined;
  for (const id of new Set([...bound, ...(opts.alsoAdapters ?? [])])) {
    // Past the roles' own adapters: what they settled stays settled.
    if (!bound.has(id) && !own) own = { repoRoot, stateDir };
    const cfg = (spec.adapters?.[id] ?? {}) as Record<string, unknown>;
    if (id === "sandbox" || id === "t3") {
      const built = id === "sandbox" ? sandboxAdapter(cfg, spec, specDir) : t3Adapter(cfg, spec, specDir);
      adapters[id] = built.adapter;
      repoRoot = built.repoRoot;
      stateDir = built.stateDir;
      continue;
    }
    if (id !== "local-subagent") throw new Error(`run: no adapter registered for "${id}" (known: local-subagent, sandbox, t3)`);
    for (const k of Object.keys(cfg)) {
      if (!(LOCAL_ADAPTER_KEYS as readonly string[]).includes(k)) {
        throw new Error(`run: adapters.${id}.${k} is not a local-subagent option (known: ${LOCAL_ADAPTER_KEYS.join(", ")})`);
      }
    }
    const rel = (p: unknown) => (typeof p === "string" ? (isAbsolute(p) ? p : resolve(specDir, p)) : undefined);
    repoRoot = rel(cfg["repoRoot"]) ?? gitToplevel(specDir);
    stateDir = rel(cfg["stateDir"]) ?? join(repoRoot, ".percheron");
    // What the provider itself writes in the checkout is the harness's own, never a task's stray write.
    const harnessPaths = (() => {
      try {
        return provider.statePaths?.(provider.parseConfig(spec.work.config)).map((p) => resolve(specDir, p)) ?? [];
      } catch {
        return []; // a config the provider refuses is reported at plan(), with its reason
      }
    })();
    const local: LocalSubagentConfig = {
      repoRoot,
      stateDir,
      ...(harnessPaths.length ? { harnessPaths } : {}),
      ...(typeof cfg["claudeBin"] === "string" ? { claudeBin: cfg["claudeBin"] } : {}),
      ...(typeof cfg["defaultModel"] === "string" ? { defaultModel: cfg["defaultModel"] } : {}),
      ...(typeof cfg["maxConcurrentTasks"] === "number" ? { maxConcurrentTasks: cfg["maxConcurrentTasks"] } : {}),
      ...(typeof cfg["confine"] === "boolean" ? { confine: cfg["confine"] } : {}),
      ...(Array.isArray(cfg["readOnlyTools"]) ? { readOnlyTools: cfg["readOnlyTools"] as string[] } : {}),
      ...(Array.isArray(cfg["writeTools"]) ? { writeTools: cfg["writeTools"] as string[] } : {}),
    };
    adapters[id] = new LocalSubagentAdapter(local);
  }
  if (own?.repoRoot && own.stateDir) ({ repoRoot, stateDir } = own as { repoRoot: string; stateDir: string });
  if (!repoRoot || !stateDir) throw new Error("run: the pipeline binds no adapter");

  // Observer registry — every observer the human steps name must exist.
  const observers: Record<string, AcceptanceObserver> = {};
  for (const step of spec.pipeline.steps) {
    if (step.kind !== "human") continue;
    const id = step.acceptance.observer;
    if (observers[id] || isBuiltInGate(id)) continue; // answered by the controller, not by an observer
    const cfg = (spec.observers?.[id] ?? {}) as Record<string, unknown>;
    const known = id === "pr-merged" ? ["repo", "facts"] : id === "git-merged" ? [] : null;
    if (!known) throw new Error(`run: no observer registered for "${id}" (known: git-merged, pr-merged, and the built-in ${BUILT_IN_GATES.join(", ")})`);
    for (const k of Object.keys(cfg)) if (!known.includes(k)) throw new Error(`run: observers.${id}.${k} is not a ${id} option (known: ${known.join(", ") || "none"})`);
    if (id === "pr-merged") {
      // Facts are read from the service that received the deliveries: by default the one that holds the ledger.
      const facts = typeof cfg["facts"] === "string" ? cfg["facts"] : spec.ledger?.remote;
      if (!facts) throw new Error("run: the pr-merged observer reads facts from a ledger service; set `ledger.remote`, or `observers.pr-merged.facts` to the service's URL");
      if (cfg["repo"] !== undefined && (typeof cfg["repo"] !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cfg["repo"]))) throw new Error("run: observers.pr-merged.repo must be `owner/name`");
      observers[id] = new PrMergedObserver(new RemoteFacts(facts), typeof cfg["repo"] === "string" ? { repo: cfg["repo"] } : {});
      continue;
    }
    observers[id] = new GitMergedObserver(repoRoot, "main");
  }

  const ledgerPath = spec.ledger ? `${spec.ledger.remote} (engagement ${spec.name})` : join(stateDir, `ledger-${spec.name}.json`);
  const ledger = ledgerOf(spec, stateDir);
  if (spec.notify && !process.env[spec.notify.webhook.urlEnv]) {
    log(`notify: ${spec.notify.webhook.urlEnv} is not set, so nobody will be told when a node escalates or parks; set it to the webhook's URL`);
  }
  const controller = new Controller(spec, { provider, adapters, observers, ledger, log, cases: true, ...(upstream.length ? { upstream } : {}), ...(spec.ledger ? { claims: {} } : {}),
    ...(spec.notify ? { notify: {
      notifier: webhookNotifier({ urlEnv: spec.notify.webhook.urlEnv, ...(spec.notify.webhook.format ? { format: spec.notify.webhook.format } : {}) }),
      ...(spec.notify.on ? { on: spec.notify.on } : {}),
      evidenceRoot: join(stateDir, "evidence"),
    } } : {}),
    // Standing rules from other engagements come from the graph the ledger service keeps; with a file ledger there is none.
    ...(spec.ledger && spec.decisions?.fromGraph !== "off" ? { precedents: new GraphPrecedents(spec.ledger.remote, spec.name) } : {}),
  });
  return { spec, specDir, warnings, controller, adapters, ledgerPath, ledger, repoRoot, stateDir, upstream: upstream.map((u) => ({ engagement: u.engagement, specFile: u.specFile })) };
}
