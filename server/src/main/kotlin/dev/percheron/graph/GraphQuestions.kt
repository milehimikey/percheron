package dev.percheron.graph

/** One question the graph can be asked by name, so nobody has to write Cypher to see how a run stands. */
data class Question(
    val name: String,
    val about: String,
    /** Parameters the question needs beyond `engagement`. */
    val needs: List<String>,
    val cypher: String,
)

/**
 * The named questions. Each is a fixed read: a caller chooses a name and
 * gives values, never a statement. Every one is scoped to an engagement,
 * except the one that looks across them for precedent.
 */
object GraphQuestions {
    val all: List<Question> =
        listOf(
            Question(
                "nodes", "Every work item: where it stands, what it has cost, how often it was sent back.", emptyList(),
                """
                MATCH (w:Work {engagement: ${'$'}engagement})
                OPTIONAL MATCH (w)<-[:attempt_of]-(r:Run)
                WITH w, count(r) AS runs, max(r.round) AS lastRound
                OPTIONAL MATCH (w)<-[:about]-(e:Event) WHERE e.kind IN ['escalated', 'reopened']
                RETURN w.node AS node, coalesce(w.terminal, CASE WHEN w.parkedAt IS NOT NULL THEN 'parked@' + w.parkedAt ELSE w.step END, 'not started') AS state,
                       runs, lastRound, coalesce(w.generation, 0) AS reopens,
                       sum(CASE WHEN e.kind = 'escalated' THEN 1 ELSE 0 END) AS escalations,
                       round(coalesce(w.spendUsd, 0) * 100) / 100 AS usd
                ORDER BY node
                """,
            ),
            Question(
                "stuck", "Work items that need a person: escalated, or parked at a gate, with the last thing recorded about each.", emptyList(),
                """
                MATCH (w:Work {engagement: ${'$'}engagement})
                WHERE w.terminal = 'escalated' OR w.parkedAt IS NOT NULL
                OPTIONAL MATCH (last:Event {key: w.lastEvent})
                RETURN w.node AS node, coalesce(w.terminal, 'parked') AS state, coalesce(w.escalatedAt, w.parkedAt) AS at,
                       last.at AS since, last.kind AS lastEvent, last.summary AS summary
                ORDER BY since
                """,
            ),
            Question(
                "repeated-failures", "Checks that failed the same way more than once on one work item, and whether the work changed in between.", emptyList(),
                """
                MATCH (w:Work {engagement: ${'$'}engagement})<-[:evidences]-(v:Evidence {kind: 'check', pass: false})
                WITH w, v.fingerprint AS failure, v.step AS step, count(*) AS times, min(v.at) AS first, max(v.at) AS last, collect(v.detail)[0] AS example
                WHERE times > 1
                OPTIONAL MATCH (w)<-[:attempt_of]-(r:Run)-[:produced]->(c:Commit) WHERE r.endedAt >= first AND r.endedAt <= last
                RETURN w.node AS node, step, times, count(DISTINCT c) AS commitsBetween, first, last, example
                ORDER BY times DESC, node
                """,
            ),
            Question(
                "cost", "What each role cost at each step: runs, spend, and how many of the runs did not end done.", emptyList(),
                """
                MATCH (w:Work {engagement: ${'$'}engagement})<-[:attempt_of]-(r:Run)
                RETURN coalesce(r.role, '(not recorded)') AS role, r.model AS model, r.step AS step, count(r) AS runs,
                       sum(CASE WHEN r.exit = 'done' THEN 0 ELSE 1 END) AS notDone,
                       round(sum(coalesce(r.usd, 0)) * 100) / 100 AS usd,
                       round(avg(r.durationMs) / 1000) AS avgSeconds
                ORDER BY usd DESC, runs DESC
                """,
            ),
            Question(
                "timeline", "What happened to one work item, in order.", listOf("node"),
                """
                MATCH (e:Event)-[:about]->(:Work {key: ${'$'}engagement + '/' + ${'$'}node})
                OPTIONAL MATCH (e)-[:by]->(a:Actor)
                RETURN e.at AS at, e.kind AS kind, e.step AS step, coalesce(e.role, a.key) AS who, e.exit AS exit, e.pass AS pass, e.usd AS usd, e.summary AS summary
                ORDER BY e.position
                """,
            ),
            Question(
                "runs", "Every run on one work item: who ran, how it ended, what it cost, what the agent said, the commit it left.", listOf("node"),
                """
                MATCH (r:Run)-[:attempt_of]->(:Work {key: ${'$'}engagement + '/' + ${'$'}node})
                OPTIONAL MATCH (r)-[:produced]->(c:Commit)
                RETURN r.startedAt AS started, r.step AS step, r.round AS round, r.generation AS generation, r.role AS role, r.model AS model,
                       r.exit AS exit, r.reported AS reported, r.usd AS usd, r.durationMs / 1000 AS seconds, substring(c.sha, 0, 12) AS commit, r.summary AS said
                ORDER BY r.position
                """,
            ),
            Question(
                "decisions", "Decisions by class: how many were made, confirmed, overruled, or still wait for a ruling.", emptyList(),
                """
                MATCH (d:Decision) WHERE d.key STARTS WITH ${'$'}engagement + '/'
                RETURN d.class AS class, count(d) AS made,
                       sum(CASE WHEN d.status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed,
                       sum(CASE WHEN d.status = 'overruled' THEN 1 ELSE 0 END) AS overruled,
                       sum(CASE WHEN d.status = 'in-force' THEN 1 ELSE 0 END) AS waiting
                ORDER BY overruled DESC, made DESC
                """,
            ),
            Question(
                "rulings", "What a person ruled on a class of question, in this engagement and every other: the precedent for a new case.", listOf("class"),
                """
                MATCH (g:Ruling)-[:rules_on]->(d:Decision {class: ${'$'}class})
                OPTIONAL MATCH (g)-[:by]->(a:Actor)
                RETURN g.ruledAt AS ruled, split(d.key, '/')[0] AS engagement, d.question AS question, g.outcome AS outcome, d.choiceText AS choice, g.reason AS reason, a.key AS by,
                       split(d.key, '/')[0] = ${'$'}engagement AS here
                ORDER BY ruled DESC
                """,
            ),
            Question(
                "specs", "The design documents this engagement's work carries out: the version each was planned against, how the work ended, and the decisions that cite the document.", emptyList(),
                """
                MATCH (w:Work {engagement: ${'$'}engagement})-[i:implements]->(s:Spec)
                OPTIONAL MATCH (d:Decision)-[:cites|concerns]->(s)
                RETURN s.key AS spec, s.title AS title, i.version AS planned, s.version AS latest, size(coalesce(s.versions, [])) AS versions,
                       w.node AS node, coalesce(w.terminal, w.step, 'not started') AS state, count(DISTINCT d) AS decisions
                ORDER BY spec
                """,
            ),
            Question(
                "symbols", "The code this engagement's work touched, by name, and what else touched the same code: other work items, in any engagement.", emptyList(),
                """
                MATCH (w:Work {engagement: ${'$'}engagement})-[t:touched]->(s:CodeSymbol)
                OPTIONAL MATCH (other:Work)-[:touched]->(s) WHERE other <> w
                RETURN w.node AS node, s.kind AS kind, s.name AS name, s.path AS path, substring(coalesce(t.commit, ''), 0, 12) AS commit,
                       s.startLine AS line, collect(DISTINCT other.key) AS alsoTouchedBy, s.key AS symbol
                ORDER BY node, path, line
                """,
            ),
            Question(
                "standing-rules", "Standing rules a person ratified in other engagements and has not retired: what a new run is handed as precedent.", emptyList(),
                """
                MATCH (r:Rule)
                WHERE r.authority = 'standing' AND r.ratifiedAt IS NOT NULL AND r.validTo IS NULL AND NOT r.key STARTS WITH ${'$'}engagement + '/'
                RETURN r.key AS id, split(r.key, '/')[0] AS engagement, r.class AS class, r.statement AS statement, r.turnedOn AS turnedOn,
                       r.validFrom AS validFrom, r.ratifiedAt AS ratifiedAt
                ORDER BY class, id
                """,
            ),
        )

    fun named(name: String): Question? = all.firstOrNull { it.name == name }
}
