package dev.percheron.graph

import com.fasterxml.jackson.databind.JsonNode
import dev.percheron.ledger.EVENT_PREFIX
import dev.percheron.ledger.FACT
import dev.percheron.ledger.NODE_STATE
import java.security.MessageDigest
import java.time.Instant

/** One stored event, as the projector read it from the event store. */
data class Stored(
    val position: Long,
    val name: String,
    val at: Instant,
    /** The engagement the event belongs to. Null for a fact, which belongs to none. */
    val engagement: String?,
    val payload: JsonNode,
)

/** One statement for the graph store. Labels and edge types come from the closed sets below, never from an event. */
data class Write(val cypher: String, val params: Map<String, Any?>)

/**
 * Node labels. The first sixteen are the vocabulary in the design notes; the
 * last three are what observing the pipeline itself needs: the engagement, the
 * event timeline, and where the projection stands.
 */
object Labels {
    const val ENGAGEMENT = "Engagement"
    const val WORK = "Work"
    const val RUN = "Run"
    const val EVIDENCE = "Evidence"
    const val DECISION = "Decision"
    const val RULING = "Ruling"
    const val RULE = "Rule"
    const val SPEC = "Spec"
    const val SOURCE = "Source"
    const val ACTOR = "Actor"
    const val REPO = "Repo"
    const val COMMIT = "Commit"
    const val PULL_REQUEST = "PullRequest"
    const val CODE_SYMBOL = "CodeSymbol"
    const val SERVICE = "Service"
    const val DEPLOY = "Deploy"
    const val SIGNAL = "Signal"
    const val STEP = "Step"
    const val EVENT = "Event"

    val all =
        listOf(
            ENGAGEMENT, WORK, RUN, EVIDENCE, DECISION, RULING, RULE, SPEC, SOURCE, ACTOR,
            REPO, COMMIT, PULL_REQUEST, CODE_SYMBOL, SERVICE, DEPLOY, SIGNAL, STEP, EVENT,
        )

    /** A `Ref.kind` from percheron's contracts to its label. An unknown kind is not written. */
    fun of(refKind: String): String? =
        when (refKind) {
            "engagement" -> ENGAGEMENT
            "node" -> WORK
            "step" -> STEP
            "run" -> RUN
            "decision" -> DECISION
            "ruling" -> RULING
            "rule" -> RULE
            "spec" -> SPEC
            "source" -> SOURCE
            "actor" -> ACTOR
            "repo" -> REPO
            "commit" -> COMMIT
            "pullRequest" -> PULL_REQUEST
            "symbol" -> CODE_SYMBOL
            "service" -> SERVICE
            "deploy" -> DEPLOY
            "signal" -> SIGNAL
            else -> null
        }
}

/**
 * Ledger events to graph writes. Pure: the same event always gives the same
 * statements, which is what makes a rebuild from an empty store come out the
 * same. Every node is keyed by an id taken from the event, never by one the
 * database made up, and every edge says how it is known (`basis`), when
 * (`at`) and from which event (`position`).
 *
 * Two layers are written. The timeline: one `Event` node per ledger event,
 * chained per work item with `next`, so what happened can be read in order.
 * The entities: work, runs, evidence, decisions, rulings, pull requests, with
 * the edges between them. A controller's claim heartbeat is most of the log
 * and says nothing new, so it only updates the work item.
 */
class GraphTranslator {
    fun translate(e: Stored): List<Write> {
        val out = mutableListOf<Write>()
        when {
            e.name == FACT -> fact(e, out)
            e.engagement == null -> return emptyList()
            e.name == NODE_STATE -> nodeState(e, e.engagement, out)
            e.name.startsWith(EVENT_PREFIX) -> event(e, e.engagement, out)
        }
        return out
    }

    // ---- node state: the latest pipeline state of one work item ----

    private fun nodeState(e: Stored, engagement: String, out: MutableList<Write>) {
        val s = e.payload
        val node = s.text("nodeKey") ?: return
        val work = "$engagement/$node"
        work(engagement, node, out)
        val refs = s["refs"]
        val props =
            mapOf(
                "step" to s.text("stepId"),
                "round" to s.long("round"),
                "generation" to (s.long("generation") ?: 0L),
                "hops" to s.long("hops"),
                "lifetimeHops" to s.long("lifetimeHops"),
                "spendUsd" to s["spend"]?.get("usd")?.takeIf { it.isNumber }?.asDouble(),
                "wallClockMs" to s["spend"]?.long("wallClockMs"),
                "terminal" to s.text("terminal"),
                "escalatedAt" to s.text("escalatedAt"),
                "parkedAt" to s["parked"]?.text("gateStepId"),
                "parkedSince" to s["parked"]?.text("since"),
                "branch" to refs?.text("branch"),
                "base" to refs?.text("base"),
                "startedAt" to refs?.text("startedAt"),
                "stateAt" to e.at.toString(),
                "statePosition" to e.position,
            )
        // A state replaces the one before it, so absent fields are cleared, not kept.
        out += Write("MATCH (w:Work {key: \$key}) SET w += \$props", mapOf("key" to work, "props" to props))
        refs?.text("pr")?.let { url ->
            pullRequestKey(url)?.let { pr ->
                node(Labels.PULL_REQUEST, pr, mapOf("url" to url), out)
                edge(Labels.WORK, work, "produced", Labels.PULL_REQUEST, pr, e, out)
            }
        }
    }

    // ---- ledger events ----

    private fun event(e: Stored, engagement: String, out: MutableList<Write>) {
        val ev = e.payload
        val kind = ev.text("kind") ?: return
        // A ruling names its node through the decision id, `<engagement>/<node>/<key>`.
        val node = ev.text("nodeKey") ?: ev["ruling"]?.get("decision")?.text("id")?.split("/")?.takeIf { it.size >= 3 }?.get(1)
        val work = node?.let { "$engagement/$it" }
        if (node != null) work(engagement, node, out) else engagement(engagement, out)

        if (kind == "claimed") {
            val by = ev.text("by") ?: return
            val actor = "controller/$by"
            node(Labels.ACTOR, actor, mapOf("type" to "controller"), out)
            out +=
                Write(
                    "MATCH (w:Work {key: \$work}) MATCH (a:Actor {key: \$actor}) " +
                        "SET w.claimedBy = \$actor, w.claimedUntil = \$until " +
                        "MERGE (a)-[r:claimed]->(w) ON CREATE SET r.since = \$at, r.basis = 'observed' SET r.until = \$until, r.position = \$position",
                    mapOf("work" to work, "actor" to actor, "until" to ev.text("until"), "at" to e.at.toString(), "position" to e.position),
                )
            return
        }

        val step = ev.text("stepId")
        timeline(e, engagement, work, kind, step, out)

        when (kind) {
            "dispatched" -> dispatched(e, engagement, work ?: return, step ?: return, out)
            "exited" -> exited(e, engagement, work ?: return, step ?: return, out)
            "check" -> {
                val detail = ev.text("detail") ?: ""
                evidence(
                    e, work ?: return, "check",
                    mapOf(
                        "step" to step, "pass" to ev["pass"]?.asBoolean(), "detail" to detail, "fingerprint" to fingerprint(detail),
                        // The numbers the step's commands reported, as JSON: a property cannot hold a map.
                        "measures" to ev["measures"]?.takeIf { it.isObject }?.toString(),
                    ),
                    out,
                )
            }
            "found" -> found(e, work ?: return, step, out)
            "judged" -> {
                val verdict = ev["verdict"]?.takeIf { it.isObject }
                val scores = verdict?.get("criteria")?.mapNotNull { c -> c["score"]?.takeIf { it.isNumber }?.asDouble() } ?: emptyList()
                evidence(
                    e, work ?: return, "verdict",
                    mapOf(
                        "step" to step,
                        "rubrics" to ev["rubrics"]?.map { it.asText() },
                        "detail" to ev.text("detail"),
                        "summary" to verdict?.text("summary"),
                        "minScore" to scores.minOrNull(),
                        "criteria" to verdict?.get("criteria")?.toString(),
                    ),
                    out,
                )
            }
            "gate-cleared" -> ev["evidence"]?.forEach { a ->
                val pr = a.text("ref")?.let(::pullRequestKey)
                if (pr != null && work != null) {
                    node(Labels.PULL_REQUEST, pr, mapOf("url" to a.text("ref")), out)
                    edge(Labels.WORK, work, "produced", Labels.PULL_REQUEST, pr, e, out)
                }
            }
            "decided" -> decided(e, engagement, node ?: return, step, out)
            "ruled" -> ruled(e, out)
            "rule-proposed" -> ruleProposed(e, out)
            "rule-ratified" -> ruleChanged(e, mapOf("authority" to "standing", "ratifiedAt" to e.at.toString()), out)
            "rule-retired" -> ruleChanged(e, mapOf("validTo" to e.at.toString(), "retiredReason" to ev.text("reason")), out)
            "brief-pinned" -> ev["sources"]?.forEach { pin ->
                val src = source(pin, out) ?: return@forEach
                out += Write(LATEST_RUN + "MATCH (s:Source {key: \$src}) MERGE (r)-[u:used]->(s) SET u.basis = 'observed', u.at = \$at, u.position = \$position",
                    mapOf("work" to work, "step" to step, "src" to src, "at" to e.at.toString(), "position" to e.position))
            }
            "pr-opened" -> {
                val pr = ev["pullRequest"]?.text("id") ?: ev.text("url")?.let(::pullRequestKey)
                if (pr != null && work != null) {
                    node(Labels.PULL_REQUEST, pr, mapOf("url" to ev.text("url"), "openedAt" to e.at.toString()), out)
                    edge(Labels.WORK, work, "produced", Labels.PULL_REQUEST, pr, e, out)
                }
            }
            "symbols-touched" -> if (work != null) symbolsTouched(e, work, out)
            "graph-derived" -> ev["nodes"]?.forEach { n ->
                val key = n.text("key") ?: return@forEach
                work(engagement, key, out)
                node(Labels.WORK, "$engagement/$key", mapOf("title" to n.text("title"), "tracking" to n.text("tracking"), "orderingHint" to n.long("orderingHint"), "group" to n.text("group")), out)
                n["dependsOn"]?.forEach { d ->
                    work(engagement, d.asText(), out)
                    edge(Labels.WORK, "$engagement/$key", "depends_on", Labels.WORK, "$engagement/${d.asText()}", e, out)
                }
                // The documents the node carries out. The edge keeps the version the work was planned against;
                // the node keeps the latest one seen and when it was first seen at that version.
                n["specs"]?.forEach { doc ->
                    val spec = doc["ref"]?.text("id") ?: return@forEach
                    val version = doc["ref"]?.text("version")
                    node(Labels.SPEC, spec, mapOf("title" to doc.text("title"), "path" to doc.text("path")), out)
                    out +=
                        Write(
                            "MATCH (s:Spec {key: \$key}) WHERE s.version IS NULL OR s.version <> \$version " +
                                "SET s.version = \$version, s.versionAt = \$at, s.versions = coalesce(s.versions, []) + \$version",
                            mapOf("key" to spec, "version" to version, "at" to e.at.toString()),
                        )
                    edge(Labels.WORK, "$engagement/$key", "implements", Labels.SPEC, spec, e, out, mapOf("version" to version))
                    doc["partOf"]?.let { link(Labels.SPEC, spec, "part_of", it, e, "observed", out) }
                }
            }
            "configured" -> {
                node(
                    Labels.ENGAGEMENT, engagement,
                    mapOf(
                        "mode" to ev.text("mode"),
                        "configHash" to ev.text("hash"),
                        "configuredAt" to e.at.toString(),
                        "maxConcurrent" to ev.long("maxConcurrent"),
                        "guards" to ev["guards"]?.toString(),
                        "budgets" to ev["budgets"]?.toString(),
                        "steps" to ev["steps"]?.mapNotNull { it.text("id") },
                    ),
                    out,
                )
                ev["roles"]?.forEach { r ->
                    val role = r.text("role") ?: return@forEach
                    val actor = "agent/$role"
                    node(Labels.ACTOR, actor, mapOf("type" to "agent", "role" to role), out)
                    edge(Labels.ACTOR, actor, "serves", Labels.ENGAGEMENT, engagement, e, out, mapOf("adapter" to r.text("adapter"), "model" to r.text("model")))
                }
            }
            "reopened" -> ev["by"]?.let { link(Labels.EVENT, e.position.toString(), "by", it, e, "observed", out) }
            "inputs-changed" -> ev["decisions"]?.forEach { d ->
                val key = d.text("id") ?: return@forEach
                node(Labels.DECISION, key, emptyMap(), out)
                edge(Labels.EVENT, e.position.toString(), "names", Labels.DECISION, key, e, out)
            }
        }
    }

    /** The event itself, on the timeline of the work item it is about (or of the engagement). */
    private fun timeline(e: Stored, engagement: String, work: String?, kind: String, step: String?, out: MutableList<Write>) {
        val ev = e.payload
        val props =
            mutableMapOf<String, Any?>(
                "kind" to kind,
                "at" to e.at.toString(),
                "position" to e.position,
                "engagement" to engagement,
                "step" to step,
                "summary" to (ev.text("summary") ?: ev.text("detail")),
            )
        when (kind) {
            "exited" -> {
                props["exit"] = ev.text("exit")
                props["usd"] = ev["spend"]?.get("usd")?.takeIf { it.isNumber }?.asDouble()
            }
            "check" -> props["pass"] = ev["pass"]?.asBoolean()
            "found" -> props["summary"] = "${ev["findings"]?.size() ?: 0} finding(s), ${ev["dropped"]?.size() ?: 0} line(s) dropped"
            "dispatched" -> {
                props["task"] = ev["task"]?.text("id")
                props["role"] = ev.text("role")
            }
            "guard-exceeded" -> ev["exceeded"]?.let { g ->
                props["guard"] = g.text("guard"); props["limit"] = g.long("limit"); props["actual"] = g.long("actual"); props["summary"] = g.text("detail")
            }
            "ruled" -> props["summary"] = ev["ruling"]?.text("reason")
            "pr-opened" -> props["summary"] = ev.text("url")
            "base-updated" ->
                props["summary"] =
                    if (ev["merged"]?.asBoolean() == true) "${ev.text("base")} merged: ${ev.text("from")?.take(12)} -> ${ev.text("to")?.take(12)}"
                    else "${ev.text("base")} conflicts in: ${ev["conflicts"]?.joinToString(", ") { it.asText() } ?: ""}"
            "graph-derived" -> props["summary"] = "${ev["nodes"]?.size() ?: 0} node(s), ${ev.text("hash")}"
            "symbols-touched" -> props["summary"] = "${ev["symbols"]?.size() ?: 0} ${ev.text("language")} symbol(s) in ${ev.long("files") ?: 0} file(s)"
            "configured" -> props["summary"] = ev.text("hash")
            "rule-retired" -> props["summary"] = ev.text("reason")
        }
        val key = e.position.toString()
        node(Labels.EVENT, key, props, out)
        // The owner of the timeline keeps the key of its last event, so the chain is one lookup, not a scan.
        val (ownerLabel, ownerKey) = if (work != null) Labels.WORK to work else Labels.ENGAGEMENT to engagement
        out +=
            Write(
                "MATCH (o:$ownerLabel {key: \$owner}) MATCH (e:Event {key: \$key}) " +
                    "MERGE (e)-[a:about]->(o) SET a.basis = 'observed' " +
                    "WITH o, e OPTIONAL MATCH (p:Event {key: o.lastEvent}) WHERE p.key <> e.key " +
                    "FOREACH (_ IN CASE WHEN p IS NULL THEN [] ELSE [1] END | MERGE (p)-[:next]->(e)) " +
                    "SET o.lastEvent = e.key",
                mapOf("owner" to ownerKey, "key" to key),
            )
    }

    private fun dispatched(e: Stored, engagement: String, work: String, step: String, out: MutableList<Write>) {
        val task = e.payload["task"] ?: return
        val taskId = task.text("id") ?: return
        val run = "$engagement/$taskId"
        // Round and generation are not on the event yet; they are read from the work item's last state.
        out +=
            Write(
                "MATCH (w:Work {key: \$work}) MERGE (r:Run {key: \$run}) " +
                    "SET r.work = \$work, r.step = \$step, r.adapter = \$adapter, r.task = \$task, r.startedAt = \$at, r.position = \$position, " +
                    "r.round = coalesce(w.round, 0), r.generation = coalesce(w.generation, 0), " +
                    "r.ref = \$work + '/' + \$step + '/' + CASE WHEN coalesce(w.generation, 0) > 0 THEN 'g' + toString(w.generation) ELSE '' END + 'r' + toString(coalesce(w.round, 0)) " +
                    "MERGE (r)-[a:attempt_of]->(w) SET a.basis = 'observed', a.at = \$at, a.position = \$position",
                mapOf("work" to work, "run" to run, "step" to step, "adapter" to task.text("adapterId"), "task" to taskId, "at" to e.at.toString(), "position" to e.position),
            )
        edge(Labels.EVENT, e.position.toString(), "started", Labels.RUN, run, e, out)
        // What the event says about the run replaces what was read from the work item's state.
        val ev = e.payload
        val said =
            mapOf(
                "ref" to ev["run"]?.text("id"),
                "role" to ev.text("role"),
                "model" to ev.text("model"),
                "round" to ev.long("round"),
                "generation" to ev.long("generation"),
                "readOnly" to ev["readOnly"]?.takeIf { it.isBoolean }?.asBoolean(),
            ).filterValues { it != null }
        if (said.isNotEmpty()) node(Labels.RUN, run, said, out)
        ev.text("role")?.let { role ->
            val actor = "agent/$role"
            node(Labels.ACTOR, actor, mapOf("type" to "agent", "role" to role), out)
            edge(Labels.RUN, run, "by", Labels.ACTOR, actor, e, out, mapOf("model" to ev.text("model")))
        }
        val inputs = e.payload["inputs"] ?: return
        inputs["decisions"]?.forEach { d -> used(run, Labels.DECISION, d, e, out) }
        inputs["precedents"]?.forEach { d -> used(run, Labels.RULE, d, e, out) }
        inputs["sources"]?.forEach { s -> s["ref"]?.let { used(run, Labels.SOURCE, it, e, out) } }
    }

    private fun used(run: String, label: String, ref: JsonNode, e: Stored, out: MutableList<Write>) {
        val key = ref.text("id") ?: return
        node(label, key, emptyMap(), out)
        edge(Labels.RUN, run, "used", label, key, e, out, mapOf("version" to ref.text("version")))
    }

    private fun exited(e: Stored, engagement: String, work: String, step: String, out: MutableList<Write>) {
        val ev = e.payload
        // A provider transition (`business:<state>`) is recorded as an exit with no task behind it.
        if (step.startsWith("business:")) {
            out += Write("MATCH (w:Work {key: \$work}) SET w.businessState = \$state", mapOf("work" to work, "state" to step.removePrefix("business:")))
            return
        }
        // An exit that names its task closes that run. An older one does not: it closes the newest run of this step still open.
        val named = ev["task"]?.text("id")?.let { "$engagement/$it" }
        val spend = ev["spend"]
        val closing =
            mapOf(
                "exit" to ev.text("exit"),
                "endedAt" to e.at.toString(),
                "reported" to ev.text("reported"),
                "summary" to ev.text("summary"),
                "usd" to spend?.get("usd")?.takeIf { it.isNumber }?.asDouble(),
                "tokens" to spend?.long("tokens"),
                "wallClockMs" to spend?.long("wallClockMs"),
                "violations" to ev["violations"]?.map { it.asText() },
            ).filterValues { it != null }
        out +=
            Write(
                (if (named != null) "MATCH (r:Run {key: \$run}) " else OPEN_RUN) +
                    "SET r += \$props, r.durationMs = duration.inSeconds(datetime(r.startedAt), datetime(\$at)).seconds * 1000 " +
                    "WITH r MATCH (e:Event {key: \$event}) MERGE (e)-[:ended]->(r)",
                mapOf("run" to named, "work" to work, "step" to step, "props" to closing, "at" to e.at.toString(), "event" to e.position.toString()),
            )
        ev["commit"]?.let { c ->
            val commit = c.text("id") ?: return@let
            node(Labels.COMMIT, commit, mapOf("sha" to c.text("version")), out)
            out += Write(
                "MATCH (e:Event {key: \$event})-[:ended]->(r:Run) MATCH (c:Commit {key: \$commit}) MERGE (r)-[p:produced]->(c) SET p.basis = 'observed', p.at = \$at, p.position = \$position",
                mapOf("event" to e.position.toString(), "commit" to commit, "at" to e.at.toString(), "position" to e.position),
            )
        }
        ev["artifacts"]?.forEachIndexed { i, a ->
            val key = "${e.position}/$i"
            node(
                Labels.EVIDENCE, key,
                mapOf("kind" to a.text("kind"), "ref" to a.text("ref"), "sha256" to a.text("sha256"), "summary" to a.text("summary"), "step" to step, "at" to e.at.toString(), "position" to e.position),
                out,
            )
            edge(Labels.EVIDENCE, key, "evidences", Labels.WORK, work, e, out)
            out += Write(
                "MATCH (e:Event {key: \$event})-[:ended]->(r:Run) MATCH (v:Evidence {key: \$key}) MERGE (r)-[p:produced]->(v) SET p.basis = 'observed', p.at = \$at, p.position = \$position",
                mapOf("event" to e.position.toString(), "key" to key, "at" to e.at.toString(), "position" to e.position),
            )
            a.text("ref")?.let(::pullRequestKey)?.let { pr ->
                node(Labels.PULL_REQUEST, pr, mapOf("url" to a.text("ref")), out)
                edge(Labels.WORK, work, "produced", Labels.PULL_REQUEST, pr, e, out)
            }
        }
    }

    private fun evidence(e: Stored, work: String, kind: String, props: Map<String, Any?>, out: MutableList<Write>) {
        val key = e.position.toString()
        node(Labels.EVIDENCE, key, props + mapOf("kind" to kind, "at" to e.at.toString(), "position" to e.position), out)
        edge(Labels.EVIDENCE, key, "evidences", Labels.WORK, work, e, out)
    }

    /**
     * What a reviewing step's findings file held, as one Evidence: how many, by
     * severity, and the class of each (one entry per finding, so a class can be
     * counted). The sentences are not on the ledger and so are not here. Its
     * kind is `found`: `findings` is the file itself, an artifact the run left.
     */
    private fun found(e: Stored, work: String, step: String?, out: MutableList<Write>) {
        val ev = e.payload
        val findings = ev["findings"]?.toList() ?: emptyList()

        fun count(severity: String) = findings.count { it.text("severity") == severity }.toLong()
        evidence(
            e, work, "found",
            mapOf(
                "step" to step,
                "findings" to findings.size.toLong(),
                "blockers" to count("blocker"),
                "majors" to count("major"),
                "minors" to count("minor"),
                "modelGaps" to count("model-gap"),
                "classes" to findings.mapNotNull { it.text("class") },
                "dropped" to (ev["dropped"]?.size() ?: 0).toLong(),
                "ref" to ev["source"]?.text("ref"),
            ),
            out,
        )
    }

    // ---- decisions, rulings, rules ----

    private fun decided(e: Stored, engagement: String, node: String, step: String?, out: MutableList<Write>) {
        val ev = e.payload
        ev["decisions"]?.forEach { d ->
            val key = d["ref"]?.text("id") ?: return@forEach
            val choice = d.text("choice")
            node(
                Labels.DECISION, key,
                mapOf(
                    "version" to d["ref"]?.text("version"),
                    "class" to d.text("class"),
                    "question" to d.text("question"),
                    "choice" to choice,
                    "choiceText" to d["options"]?.firstOrNull { it.text("id") == choice }?.text("text"),
                    "options" to d["options"]?.toString(),
                    "optionIds" to d["options"]?.map { it.text("id") ?: "" },
                    "optionTexts" to d["options"]?.map { it.text("text") ?: "" },
                    "confidence" to d.text("confidence"),
                    "reversibility" to d.text("reversibility"),
                    "wrongIf" to d.text("wrongIf"),
                    "scopeLevel" to d["scope"]?.text("level"),
                    "basis" to d["basis"]?.mapNotNull { it.text("cite") },
                    "role" to d["madeBy"]?.text("role"),
                    "model" to d["madeBy"]?.text("model"),
                    "decidedAt" to d.text("decidedAt"),
                    "step" to step,
                    "status" to "in-force",
                ),
                out,
            )
            edge(Labels.EVENT, e.position.toString(), "recorded", Labels.DECISION, key, e, out)
            d["scope"]?.get("ref")?.let { link(Labels.DECISION, key, "concerns", it, e, "observed", out) }
            d["basis"]?.forEach { c -> c["ref"]?.let { link(Labels.DECISION, key, "cites", it, e, "observed", out) } }
            // A citation `path:line` that names a known document's path is a link to that document.
            d["basis"]?.forEach { c ->
                val m = CITE.find(c.text("cite") ?: "") ?: return@forEach
                out +=
                    Write(
                        "MATCH (d:Decision {key: \$key}) MATCH (s:Spec) WHERE s.path = \$path OR \$path ENDS WITH '/' + s.path " +
                            "MERGE (d)-[r:cites]->(s) ON CREATE SET r.basis = 'observed', r.at = \$at, r.position = \$position " +
                            "SET r.lines = [l IN coalesce(r.lines, []) WHERE l <> \$line] + \$line",
                        mapOf("key" to key, "path" to m.groupValues[1], "line" to m.groupValues[2].toLong(), "at" to e.at.toString(), "position" to e.position),
                    )
            }
            d["supersedes"]?.let { link(Labels.DECISION, key, "supersedes", it, e, "observed", out) }
            d["applies"]?.let { link(Labels.DECISION, key, "applies", it, e, "inferred", out) }
            // What the agent believes rests on the decision is a claim until a dispatch manifest shows it.
            d["claimedDependents"]?.forEach { dep ->
                val label = Labels.of(dep.text("kind") ?: "") ?: return@forEach
                val depKey = dep.text("id") ?: return@forEach
                node(label, depKey, emptyMap(), out)
                edge(label, depKey, "depends_on", Labels.DECISION, key, e, out, mapOf("claimed_by" to d["madeBy"]?.text("role")), basis = "inferred")
            }
            d["madeBy"]?.get("run")?.text("id")?.let { runRef ->
                out += Write(
                    "MATCH (d:Decision {key: \$key}) MATCH (r:Run {ref: \$ref}) MERGE (r)-[p:produced]->(d) SET p.basis = 'observed', p.at = \$at, p.position = \$position",
                    mapOf("key" to key, "ref" to runRef, "at" to e.at.toString(), "position" to e.position),
                )
            }
        }
        ev["withdrawn"]?.forEach { w ->
            out += Write(
                "MATCH (d:Decision {key: \$key}) WHERE d.status = 'in-force' SET d.status = 'superseded', d.supersededAt = \$at",
                mapOf("key" to "$engagement/$node/${w.asText()}", "at" to e.at.toString()),
            )
        }
    }

    private fun ruled(e: Stored, out: MutableList<Write>) {
        val r = e.payload["ruling"] ?: return
        val key = r["ref"]?.text("id") ?: return
        val decision = r["decision"]?.text("id") ?: return
        val outcome = r.text("outcome")
        node(
            Labels.RULING, key,
            mapOf(
                "outcome" to outcome,
                "reason" to r.text("reason"),
                "effect" to r.text("effect"),
                "via" to r.text("via"),
                "ruledAt" to r.text("ruledAt"),
                "firstOpenedAt" to r.text("firstOpenedAt"),
                "replacementChoice" to r.text("replacementChoice"),
                "decisionVersion" to r["decision"]?.text("version"),
            ),
            out,
        )
        node(Labels.DECISION, decision, emptyMap(), out)
        edge(Labels.RULING, key, "rules_on", Labels.DECISION, decision, e, out)
        edge(Labels.EVENT, e.position.toString(), "recorded", Labels.RULING, key, e, out)
        r["ruledBy"]?.let { link(Labels.RULING, key, "by", it, e, "observed", out) }
        val status = if (outcome == "overrule") "overruled" else "confirmed"
        out += Write(
            // An overrule puts the person's choice on the record: one of the options weighed, or one they wrote themselves.
            "MATCH (d:Decision {key: \$key}) SET d.status = \$status, d.ruledAt = \$at, d.choice = coalesce(\$choice, d.choice), " +
                "d.choiceText = CASE WHEN \$choice IS NULL THEN d.choiceText ELSE coalesce(\$ownText, " +
                "[i IN range(0, size(coalesce(d.optionIds, [])) - 1) WHERE d.optionIds[i] = \$choice | d.optionTexts[i]][0], d.choiceText) END",
            mapOf(
                "key" to decision, "status" to status, "at" to e.at.toString(),
                "choice" to r.text("replacementChoice").takeIf { outcome == "overrule" },
                "ownText" to r["replacementOption"]?.text("text").takeIf { outcome == "overrule" },
            ),
        )
    }

    private fun ruleProposed(e: Stored, out: MutableList<Write>) {
        val p = e.payload["rule"] ?: return
        val key = p["ref"]?.text("id") ?: return
        val support = p["support"]
        node(
            Labels.RULE, key,
            mapOf(
                "class" to p.text("class"),
                "statement" to p.text("statement"),
                "turnedOn" to p["turnedOn"]?.map { it.asText() },
                "authority" to p.text("authority"),
                "validFrom" to p.text("validFrom"),
                "validTo" to p.text("validTo"),
                "reviewBy" to p.text("reviewBy"),
                "confirms" to support?.long("confirm"),
                "overrules" to support?.long("overrule"),
                "exceptions" to support?.long("exception"),
            ),
            out,
        )
        edge(Labels.EVENT, e.position.toString(), "recorded", Labels.RULE, key, e, out)
        p["scope"]?.get("ref")?.let { link(Labels.RULE, key, "concerns", it, e, "observed", out) }
        support?.get("rulings")?.forEach { link(Labels.RULE, key, "supported_by", it, e, "observed", out) }
    }

    private fun ruleChanged(e: Stored, props: Map<String, Any?>, out: MutableList<Write>) {
        val key = e.payload["rule"]?.text("id") ?: return
        node(Labels.RULE, key, props, out)
        edge(Labels.EVENT, e.position.toString(), "recorded", Labels.RULE, key, e, out)
        e.payload["by"]?.let { link(Labels.RULE, key, "by", it, e, "observed", out) }
    }

    // ---- facts from outside systems ----

    /**
     * The code a finished node's change touched. A symbol is one node however often it is touched: the edge
     * from the work says when and at which commit, so "what else changed this" is one hop.
     */
    private fun symbolsTouched(e: Stored, work: String, out: MutableList<Write>) {
        val ev = e.payload
        val language = ev.text("language")
        val repo = ev["repo"]?.text("id")
        if (repo != null) node(Labels.REPO, repo, mapOf("name" to repo.removePrefix("github/")), out)
        val commit = ev["commit"]?.text("id")
        if (commit != null) {
            node(Labels.COMMIT, commit, mapOf("sha" to ev["commit"]?.text("version")), out)
            if (repo != null) edge(Labels.COMMIT, commit, "part_of", Labels.REPO, repo, e, out)
        }
        val sha = ev["commit"]?.text("version")
        ev["symbols"]?.forEach { s ->
            val key = s["ref"]?.text("id") ?: return@forEach
            val lines = s["lines"]?.takeIf { it.isArray && it.size() == 2 }
            node(
                Labels.CODE_SYMBOL, key,
                mapOf(
                    "name" to s.text("name"), "kind" to s.text("kind"), "language" to language, "path" to s.text("path"),
                    "startLine" to lines?.get(0)?.asLong(), "endLine" to lines?.get(1)?.asLong(), "seenAt" to e.at.toString(),
                ),
                out,
            )
            edge(Labels.WORK, work, "touched", Labels.CODE_SYMBOL, key, e, out, mapOf("commit" to sha, "lastAt" to e.at.toString()))
            if (commit != null) edge(Labels.COMMIT, commit, "touches", Labels.CODE_SYMBOL, key, e, out)
            if (repo != null) edge(Labels.CODE_SYMBOL, key, "part_of", Labels.REPO, repo, e, out)
            s["within"]?.text("id")?.let { owner ->
                node(Labels.CODE_SYMBOL, owner, mapOf("language" to language), out)
                edge(Labels.CODE_SYMBOL, key, "within", Labels.CODE_SYMBOL, owner, e, out)
            }
        }
    }

    private fun fact(e: Stored, out: MutableList<Write>) {
        val ev = e.payload
        val subject = ev["subject"] ?: return
        val label = Labels.of(subject.text("kind") ?: "") ?: return
        val key = subject.text("id") ?: return
        val fact = ev.text("fact") ?: return
        val attrs = ev["attributes"]
        // What a thing's state is, is said by the facts that end or settle it: a pull request is merged or closed.
        // A review and a check run are things that happened to it. A review is kept as the pull request's latest
        // review; a check run is one of several on a commit, so it is an event about the commit and nothing more.
        val props =
            when (fact) {
                in REVIEW_FACTS -> mutableMapOf<String, Any?>("review" to fact, "reviewAt" to e.at.toString())
                in CHECK_FACTS -> mutableMapOf()
                // Opening a pull request, or pushing to it, says which commit it is on. Neither settles it, and one that
                // arrives late (a delivery sent again) must not undo a merge or rewrite what it recorded. The commit is
                // still joined to the pull request below.
                in HEAD_FACTS -> mutableMapOf()
                else -> mutableMapOf<String, Any?>("state" to fact, "stateAt" to e.at.toString()).also { state ->
                    // Attributes are typed, bounded fields the translator copied out; they become properties as they are.
                    attrs?.properties()?.forEach { (k, v) -> if (ATTRIBUTE.matches(k)) state[k] = v.asText() }
                }
            }
        node(label, key, props, out)
        val eventKey = e.position.toString()
        node(Labels.EVENT, eventKey, mapOf("kind" to "fact-observed", "fact" to fact, "at" to e.at.toString(), "position" to e.position, "summary" to "$fact: $key"), out)
        edge(Labels.EVENT, eventKey, "about", label, key, e, out)
        ev["source"]?.let { pin -> source(pin, out)?.let { edge(Labels.EVENT, eventKey, "cites", Labels.SOURCE, it, e, out) } }
        if (label == Labels.PULL_REQUEST) {
            ev["source"]?.text("uri")?.let { node(label, key, mapOf("url" to it), out) }
            attrs?.text("repo")?.let { repo ->
                val repoKey = "github/$repo"
                node(Labels.REPO, repoKey, mapOf("name" to repo), out)
                edge(label, key, "part_of", Labels.REPO, repoKey, e, out)
                listOfNotNull(attrs.text("headSha")?.let { it to "head" }, attrs.text("mergeCommit")?.let { it to "merge" }).forEach { (sha, role) ->
                    val commit = "$repoKey/commit/$sha"
                    node(Labels.COMMIT, commit, mapOf("sha" to sha), out)
                    edge(Labels.COMMIT, commit, "part_of", label, key, e, out, mapOf("role" to role))
                    edge(Labels.COMMIT, commit, "part_of", Labels.REPO, repoKey, e, out)
                }
            }
        }
    }

    private fun source(pin: JsonNode, out: MutableList<Write>): String? {
        val key = pin["ref"]?.text("id") ?: return null
        node(
            Labels.SOURCE, key,
            mapOf(
                "system" to pin.text("system"),
                "uri" to pin.text("uri"),
                "sha256" to pin.text("sha256"),
                "versionMarker" to pin.text("versionMarker"),
                "retrievedAt" to pin.text("retrievedAt"),
                "query" to pin.text("query"),
                "excerpt" to pin.text("excerpt"),
            ),
            out,
        )
        return key
    }

    // ---- helpers ----

    private fun engagement(name: String, out: MutableList<Write>) = node(Labels.ENGAGEMENT, name, mapOf("name" to name), out)

    private fun work(engagement: String, node: String, out: MutableList<Write>) {
        engagement(engagement, out)
        val key = "$engagement/$node"
        node(Labels.WORK, key, mapOf("node" to node, "engagement" to engagement), out)
        out += Write(
            "MATCH (w:Work {key: \$work}) MATCH (g:Engagement {key: \$engagement}) MERGE (w)-[p:part_of]->(g) ON CREATE SET p.basis = 'observed'",
            mapOf("work" to key, "engagement" to engagement),
        )
    }

    /** Creates the node if it is new and sets the properties given. A null property is left as it was. */
    private fun node(label: String, key: String, props: Map<String, Any?>, out: MutableList<Write>) {
        out += Write("MERGE (n:$label {key: \$key}) SET n += \$props", mapOf("key" to key, "props" to props.filterValues { it != null }))
    }

    private fun edge(
        fromLabel: String, from: String, type: String, toLabel: String, to: String, e: Stored, out: MutableList<Write>,
        props: Map<String, Any?> = emptyMap(), basis: String = "observed",
    ) {
        out += Write(
            "MATCH (a:$fromLabel {key: \$from}) MATCH (b:$toLabel {key: \$to}) MERGE (a)-[r:$type]->(b) " +
                "ON CREATE SET r.basis = \$basis, r.at = \$at, r.position = \$position SET r += \$props",
            mapOf("from" to from, "to" to to, "basis" to basis, "at" to e.at.toString(), "position" to e.position, "props" to props.filterValues { it != null }),
        )
    }

    /** An edge to whatever a `Ref` names. The target is created as a placeholder if nothing has described it yet. */
    private fun link(fromLabel: String, from: String, type: String, ref: JsonNode, e: Stored, basis: String, out: MutableList<Write>) {
        val label = Labels.of(ref.text("kind") ?: "") ?: return
        val key = ref.text("id") ?: return
        node(label, key, emptyMap(), out)
        edge(fromLabel, from, type, label, key, e, out, basis = basis)
    }

    companion object {
        private val DURATION = Regex("\\b\\d+(\\.\\d+)?\\s?(ms|s|m|h)\\b(\\s\\d+(\\.\\d+)?\\s?(ms|s|m|h)\\b)*")
        /** `slices/my-account.md:101`: a file and a line. */
        private val CITE = Regex("^\\s*([\\w./-]+\\.[A-Za-z0-9]+):(\\d+)")
        private val ATTRIBUTE = Regex("[A-Za-z][A-Za-z0-9]{0,39}")
        private val REVIEW_FACTS = setOf("changes-requested", "approved", "review-dismissed")
        private val CHECK_FACTS = setOf("checks-passed", "checks-failed")
        private val HEAD_FACTS = setOf("opened", "head-moved")
        private val PULL_URL = Regex("^https://github\\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/(\\d+)/?$")

        /** The newest run of a step on a work item, open or not. */
        private const val LATEST_RUN =
            "MATCH (:Work {key: \$work})<-[:attempt_of]-(r:Run {step: \$step}) WITH r ORDER BY r.position DESC LIMIT 1 "

        /** The newest run of a step on a work item that has not exited. */
        private const val OPEN_RUN =
            "MATCH (:Work {key: \$work})<-[:attempt_of]-(r:Run {step: \$step}) WHERE r.exit IS NULL WITH r ORDER BY r.position DESC LIMIT 1 "

        /** `https://github.com/<owner>/<repo>/pull/<n>` to the id facts use for the same pull request. */
        fun pullRequestKey(url: String): String? = PULL_URL.find(url.trim())?.let { m -> "github/${m.groupValues[1]}/${m.groupValues[2]}/pull/${m.groupValues[3]}" }

        /**
         * The same failure gives the same fingerprint, whatever its timings and
         * counts say: durations ("1m 3s", "58s") and digits are dropped before hashing. It is what lets a query
         * ask "did this check fail the same way twice".
         */
        fun fingerprint(detail: String): String {
            val shape = detail.replace(DURATION, "~").replace(Regex("[0-9]+"), "#").replace(Regex("\\s+"), " ").trim()
            return MessageDigest.getInstance("SHA-256").digest(shape.toByteArray()).take(8).joinToString("") { "%02x".format(it) }
        }
    }
}

private fun JsonNode.text(field: String): String? = this[field]?.takeIf { it.isValueNode && !it.isNull }?.asText()

private fun JsonNode.long(field: String): Long? = this[field]?.takeIf { it.isNumber }?.asLong()
