package dev.percheron.graph

import com.fasterxml.jackson.databind.ObjectMapper
import dev.percheron.ledger.EVENT_PREFIX
import dev.percheron.ledger.FACT
import dev.percheron.ledger.NODE_STATE
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.neo4j.driver.AuthTokens
import org.neo4j.driver.Driver
import org.neo4j.driver.GraphDatabase
import org.testcontainers.containers.Neo4jContainer
import org.testcontainers.junit.jupiter.Testcontainers
import org.testcontainers.utility.DockerImageName
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The translator and the store against a real Neo4j: one slice's life as the
 * controller writes it (two failed validates, an escalation, a reopen, a
 * review, a decision and its overrule, a pull request, a merge seen by the
 * webhook), then the questions the graph is for.
 */
@Testcontainers(disabledWithoutDocker = true)
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class GraphProjectionTest {
    private val neo4j = Neo4jContainer(DockerImageName.parse("neo4j:5-community")).withoutAuthentication()
    private val json = ObjectMapper()
    private val translator = GraphTranslator()
    private lateinit var driver: Driver
    private lateinit var store: GraphStore

    @BeforeAll
    fun up() {
        neo4j.start()
        driver = GraphDatabase.driver(neo4j.boltUrl, AuthTokens.none())
        store = GraphStore(driver)
    }

    @AfterAll
    fun down() {
        driver.close()
        neo4j.stop()
    }

    @BeforeEach
    fun empty() {
        store.clear()
        store.prepare()
    }

    private val eng = "bench"
    private val pr = "https://github.com/acme/shed/pull/7"

    private fun state(round: Int, step: String?, extra: String = "") =
        NODE_STATE to """{"nodeKey":"my-account","stepId":${step?.let { "\"$it\"" }},"round":$round,"hops":$round,"spend":{"usd":${round + 0.5}},"refs":{"branch":"b/my-account"}$extra}"""

    private fun ev(body: String) = EVENT_PREFIX + Regex("\"kind\":\"([a-z-]+)\"").find(body)!!.groupValues[1] to body

    private val story: List<Pair<String, String>> =
        listOf(
            ev("""{"kind":"claimed","nodeKey":"my-account","by":"c1","until":"2026-01-01T00:01:00Z"}"""),
            state(0, "implement"),
            ev("""{"kind":"dispatched","nodeKey":"my-account","stepId":"implement","task":{"adapterId":"sandbox","id":"my-account:aaa"}}"""),
            ev("""{"kind":"exited","nodeKey":"my-account","stepId":"implement","exit":"done","artifacts":[{"kind":"continuationNote","ref":"note.md","summary":"did it"}]}"""),
            ev("""{"kind":"decided","nodeKey":"my-account","stepId":"implement","decisions":[{"ref":{"kind":"decision","id":"bench/my-account/check-order","version":"1"},"class":"api-shape","scope":{"level":"node","ref":{"kind":"node","id":"bench/my-account"}},"question":"Which check comes first for a malformed id?","options":[{"id":"a","text":"bad input"},{"id":"b","text":"requester-mismatch"}],"choice":"b","basis":[{"cite":"constitution.md:171"}],"confidence":"low","reversibility":"cheap","claimedDependents":[{"kind":"node","id":"bench/neighbors"}],"madeBy":{"role":"implementer","model":"sonnet","run":{"kind":"run","id":"bench/my-account/implement/r0"}},"decidedAt":"2026-01-01T00:00:05Z"}]}"""),
            ev("""{"kind":"check","nodeKey":"my-account","stepId":"validate","pass":false,"detail":"./gradlew test -> 1 (64s) | BUILD FAILED in 1m 3s"}"""),
            state(1, "implement", ""","rounds":{"validate->implement":1}"""),
            ev("""{"kind":"dispatched","nodeKey":"my-account","stepId":"implement","task":{"adapterId":"sandbox","id":"my-account:bbb"},"inputs":{"decisions":[{"kind":"decision","id":"bench/my-account/check-order","version":"1"}]}}"""),
            ev("""{"kind":"exited","nodeKey":"my-account","stepId":"implement","exit":"done","artifacts":[]}"""),
            ev("""{"kind":"check","nodeKey":"my-account","stepId":"validate","pass":false,"detail":"./gradlew test -> 1 (59s) | BUILD FAILED in 58s"}"""),
            ev("""{"kind":"guard-exceeded","nodeKey":"my-account","exceeded":{"guard":"maxRounds","limit":1,"actual":2,"nodeKey":"my-account","detail":"validate->implement"}}"""),
            ev("""{"kind":"escalated","nodeKey":"my-account","summary":"guard maxRounds exceeded on validate->implement: 2 vs limit 1"}"""),
            state(1, "validate", ""","terminal":"escalated","escalatedAt":"validate""""),
            ev("""{"kind":"ruled","ruling":{"ref":{"kind":"ruling","id":"bench/my-account/check-order#r1"},"decision":{"kind":"decision","id":"bench/my-account/check-order","version":"1"},"outcome":"overrule","replacementChoice":"a","reason":"not-signed-in, then bad input, then requester-mismatch","effect":"this-decision","ruledBy":{"kind":"actor","id":"human/owner"},"ruledAt":"2026-01-01T01:00:00Z","via":"cli"}}"""),
            ev("""{"kind":"reopened","nodeKey":"my-account","summary":"owner ruling on the order of checks"}"""),
            state(0, "review", ""","generation":1"""),
            ev("""{"kind":"dispatched","nodeKey":"my-account","stepId":"review","task":{"adapterId":"sandbox","id":"my-account:ccc"}}"""),
            ev("""{"kind":"dispatched","nodeKey":"my-account","stepId":"critique","task":{"adapterId":"sandbox","id":"my-account:ddd"}}"""),
            ev("""{"kind":"exited","nodeKey":"my-account","stepId":"review","exit":"done","artifacts":[{"kind":"findings","ref":"review/findings.md"}]}"""),
            ev("""{"kind":"exited","nodeKey":"my-account","stepId":"critique","exit":"done","artifacts":[{"kind":"findings","ref":"critic/findings.md"}]}"""),
            ev("""{"kind":"gate-parked","nodeKey":"my-account","stepId":"merge-gate"}"""),
            state(0, "merge-gate", ""","generation":1,"parked":{"gateStepId":"merge-gate","since":"2026-01-01T02:00:00Z"},"refs":{"branch":"b/my-account","pr":"$pr"}"""),
            FACT to """{"kind":"fact-observed","subject":{"kind":"pullRequest","id":"github/acme/shed/pull/7","version":"abc"},"fact":"merged","source":{"ref":{"kind":"source","id":"github/delivery/d1"},"system":"github","uri":"$pr","sha256":"00","retrievedAt":"2026-01-01T03:00:00Z"},"attributes":{"repo":"acme/shed","number":"7","branch":"b/my-account","base":"main","headSha":"abc","mergeCommit":"def"}}""",
            ev("""{"kind":"gate-cleared","nodeKey":"my-account","stepId":"merge-gate","evidence":[{"kind":"report","ref":"$pr","summary":"merged"}]}"""),
            state(0, null, ""","generation":1,"terminal":"done","refs":{"branch":"b/my-account","pr":"$pr"}"""),
        )

    private fun project(events: List<Pair<String, String>> = story) {
        events.forEachIndexed { i, (name, body) ->
            val stored = Stored(i + 1L, name, Instant.parse("2026-01-01T00:00:00Z").plusSeconds(i * 60L), if (name == FACT) null else eng, json.readTree(body))
            store.apply(translator.translate(stored), stored.position, 1, 0)
        }
    }

    private fun <T> one(cypher: String, read: (org.neo4j.driver.Record) -> T): T = driver.session().use { s -> read(s.run(cypher).single()) }

    private fun count(cypher: String): Long = one(cypher) { it[0].asLong() }

    @Test
    fun `a review and a check run are events about the pull request and the commit, and neither changes what state the pull request is in`() {
        val source = """"source":{"ref":{"kind":"source","id":"github/delivery/d7"},"system":"github","uri":"$pr","sha256":"00","retrievedAt":"2026-01-01T03:00:00Z"}"""
        project(
            story +
                listOf(
                    FACT to """{"kind":"fact-observed","subject":{"kind":"pullRequest","id":"github/acme/shed/pull/7","version":"abc"},"fact":"changes-requested",$source,"attributes":{"repo":"acme/shed","number":"7","branch":"b/my-account","base":"main","headSha":"0ld","reviewId":"11","reviewer":"ann"}}""",
                    FACT to """{"kind":"fact-observed","subject":{"kind":"commit","id":"github/acme/shed/commit/abc","version":"abc"},"fact":"checks-failed",$source,"attributes":{"repo":"acme/shed","headSha":"abc","conclusion":"failure","runId":"5","pulls":"7"}}""",
                    FACT to """{"kind":"fact-observed","subject":{"kind":"pullRequest","id":"github/acme/shed/pull/7","version":"0ld"},"fact":"head-moved",$source,"attributes":{"repo":"acme/shed","number":"7","branch":"b/my-account","base":"main","headSha":"0ld","happenedAt":"2026-01-01T02:00:00Z"}}""",
                    FACT to """{"kind":"fact-observed","subject":{"kind":"commit","id":"github/acme/shed/commit/abc","version":"abc"},"fact":"checks-passed",$source,"attributes":{"repo":"acme/shed","headSha":"abc","conclusion":"success","statusId":"9","happenedAt":"2026-01-01T02:00:00Z"}}""",
                ),
        )
        val prNode = one("MATCH (pr:PullRequest {key: 'github/acme/shed/pull/7'}) RETURN pr") { it["pr"].asNode().asMap() }
        assertEquals("merged", prNode["state"], "a review that arrives after the merge does not undo it")
        assertEquals("abc", prNode["headSha"], "nor does it rewrite what the merge recorded")
        assertEquals("changes-requested", prNode["review"])
        assertEquals(1, count("MATCH (:Event {fact: 'changes-requested'})-[:about]->(:PullRequest {key: 'github/acme/shed/pull/7'}) RETURN count(*)"))
        assertEquals(1, count("MATCH (:Event {fact: 'checks-failed'})-[:about]->(c:Commit {key: 'github/acme/shed/commit/abc'}) WHERE c.state IS NULL AND c.conclusion IS NULL RETURN count(*)"))
        assertEquals(1, count("MATCH (:Event {fact: 'head-moved'})-[:about]->(pr:PullRequest {key: 'github/acme/shed/pull/7', state: 'merged', headSha: 'abc'}) RETURN count(*)"), "a push that is delivered late says which commit the pull request was on, and undoes nothing")
        assertEquals(1, count("MATCH (:Commit {key: 'github/acme/shed/commit/0ld'})-[:part_of {role: 'head'}]->(:PullRequest {key: 'github/acme/shed/pull/7'}) RETURN count(*)"))
        assertEquals(1, count("MATCH (:Event {fact: 'checks-passed'})-[:about]->(:Commit {key: 'github/acme/shed/commit/abc'}) RETURN count(*)"), "a commit status is an event about its commit, as a check run is")
    }

    @Test
    fun `the chain from pull request to work to run to decision to ruling can be walked`() {
        project()
        val row =
            one(
                "MATCH (pr:PullRequest {key: 'github/acme/shed/pull/7'})<-[:produced]-(w:Work)<-[:attempt_of]-(r:Run)-[:produced]->(d:Decision)<-[:rules_on]-(g:Ruling)-[:by]->(a:Actor) " +
                    "RETURN w.key AS work, r.ref AS run, d.status AS status, d.choice AS choice, g.reason AS reason, a.key AS actor, pr.state AS state",
            ) { it.asMap() }
        assertEquals("bench/my-account", row["work"])
        assertEquals("bench/my-account/implement/r0", row["run"])
        assertEquals("overruled", row["status"])
        assertEquals("a", row["choice"])
        assertEquals("human/owner", row["actor"])
        assertEquals("merged", row["state"])
        assertEquals(1, count("MATCH (:Commit {sha: 'def'})-[:part_of {role: 'merge'}]->(:PullRequest) RETURN count(*)"))
    }

    @Test
    fun `a run is closed by the exit of its own step, and a later run of the step is a different run`() {
        project()
        assertEquals(4, count("MATCH (r:Run) RETURN count(r)"))
        assertEquals(0, count("MATCH (r:Run) WHERE r.exit IS NULL RETURN count(r)"))
        assertEquals(1, count("MATCH (r:Run {step: 'implement', round: 1})-[:used {version: '1'}]->(:Decision) RETURN count(r)"))
        assertEquals("bench/my-account/review/g1r0", one("MATCH (r:Run {step: 'review'}) RETURN r.ref") { it[0].asString() })
        assertEquals(1, count("MATCH (:Run {step: 'critique'})-[:produced]->(v:Evidence {kind: 'findings', ref: 'critic/findings.md'}) RETURN count(v)"))
    }

    @Test
    fun `a step's findings are one evidence with its counts, a check keeps its measures, and a decision what would make it wrong`() {
        project(
            listOf(
                ev("""{"kind":"check","nodeKey":"my-account","stepId":"probe","pass":true,"detail":"probe.sh -> 0","ms":41000,"measures":{"mutants":38,"killed":29,"strength":85.3}}"""),
                ev("""{"kind":"found","nodeKey":"my-account","stepId":"review","findings":[{"severity":"major","class":"security","at":"src/A.kt:12","against":"slice.md:40","line":3},{"severity":"minor","class":"test-honesty","against":"slice.md:44","line":5},{"severity":"minor","class":"security","against":"constitution.md:9","line":7}],"resolved":1,"dropped":["line 9: `performance` is not a class this engagement declares"],"source":{"ref":"review/findings.md","sha256":"00"}}"""),
                ev("""{"kind":"found","nodeKey":"my-account","stepId":"critique","findings":[]}"""),
                ev("""{"kind":"decided","nodeKey":"my-account","stepId":"implement","decisions":[{"ref":{"kind":"decision","id":"bench/my-account/id-form","version":"1"},"question":"q","options":[{"id":"a","text":"t"}],"choice":"a","basis":[{"cite":"constitution.md:171","pin":{"line":171,"sha256":"11"}}],"wrongIf":"the path id is ever not a UUID","madeBy":{"role":"implementer","run":{"kind":"run","id":"bench/my-account/implement/r0"}}}],"unpinned":["id-form: constitution.md:999"]}"""),
            ),
        )
        val found = one("MATCH (v:Evidence {kind: 'found', step: 'review'})-[:evidences]->(:Work {key: 'bench/my-account'}) RETURN v") { it[0].asNode().asMap() }
        assertEquals(3L, found["findings"])
        assertEquals(1L, found["majors"])
        assertEquals(2L, found["minors"])
        assertEquals(0L, found["blockers"])
        assertEquals(1L, found["dropped"])
        assertEquals(listOf("security", "test-honesty", "security"), found["classes"])
        assertEquals("review/findings.md", found["ref"])
        assertEquals(0L, one("MATCH (v:Evidence {kind: 'found', step: 'critique'}) RETURN v.findings") { it[0].asLong() })
        assertEquals("3 finding(s), 1 line(s) dropped", one("MATCH (e:Event {kind: 'found', step: 'review'}) RETURN e.summary") { it[0].asString() })
        // How often each class was found, which is what the class list is judged by.
        assertEquals(2, count("MATCH (v:Evidence {kind: 'found'}) UNWIND v.classes AS c WITH c WHERE c = 'security' RETURN count(c)"))

        val measures = one("MATCH (v:Evidence {kind: 'check', step: 'probe'}) RETURN v.measures") { it[0].asString() }
        assertEquals(85.3, json.readTree(measures)["strength"].asDouble())
        assertEquals("the path id is ever not a UUID", one("MATCH (d:Decision {key: 'bench/my-account/id-form'}) RETURN d.wrongIf") { it[0].asString() })
    }

    @Test
    fun `the same check failing the same way twice can be asked for`() {
        project()
        val repeats =
            count(
                "MATCH (w:Work)<-[:evidences]-(v:Evidence {kind: 'check', pass: false}) " +
                    "WITH w, v.fingerprint AS f, count(*) AS n WHERE n > 1 RETURN count(*)",
            )
        assertEquals(1, repeats)
    }

    @Test
    fun `the timeline of a work item is one chain in order, and a claim is not on it`() {
        project()
        val kinds =
            driver.session().use { s ->
                s.run("MATCH (e:Event)-[:about]->(:Work {key: 'bench/my-account'}) RETURN e.kind AS kind ORDER BY e.position").list { it["kind"].asString() }
            }
        assertEquals("dispatched", kinds.first())
        assertEquals("gate-cleared", kinds.last())
        assertTrue("claimed" !in kinds)
        // Every event but the first has exactly one before it.
        assertEquals(kinds.size - 1L, count("MATCH (:Event)-[n:next]->(e:Event)-[:about]->(:Work {key: 'bench/my-account'}) RETURN count(n)"))
        assertEquals("controller/c1", one("MATCH (w:Work {key: 'bench/my-account'}) RETURN w.claimedBy") { it[0].asString() })
    }

    @Test
    fun `the work item holds its latest state, and a field the state no longer has is cleared`() {
        project()
        val w = one("MATCH (w:Work {key: 'bench/my-account'}) RETURN w") { it[0].asNode().asMap() }
        assertEquals("done", w["terminal"])
        assertEquals(1L, w["generation"])
        assertNull(w["parkedAt"])
        assertNull(w["escalatedAt"])
    }

    @Test
    fun `an agent's claim of what depends on a decision is marked inferred`() {
        project()
        assertEquals("inferred", one("MATCH (:Work {key: 'bench/neighbors'})-[r:depends_on]->(:Decision) RETURN r.basis") { it[0].asString() })
        assertEquals(0, count("MATCH ()-[r]->() WHERE r.basis IS NULL AND NOT type(r) IN ['next', 'started', 'ended'] RETURN count(r)"))
    }

    @Test
    fun `a rebuild from an empty store gives the same graph`() {
        project()
        val first = store.fingerprint()
        assertEquals(story.size.toLong(), store.position())
        store.clear()
        store.prepare()
        assertNull(store.position())
        project()
        assertEquals(first, store.fingerprint())
        assertTrue(first.size > 40)
    }

    /** The same kind of story as the controller writes it since events carry the run, its cost and what it left. */
    private val told: List<Pair<String, String>> =
        listOf(
            ev("""{"kind":"graph-derived","derivedFrom":{"id":"workplan","version":"0.1"},"hash":"h1","nodes":[{"key":"a","dependsOn":[],"title":"Slice A"},{"key":"b","dependsOn":["a"]}]}"""),
            ev("""{"kind":"configured","hash":"c1","mode":"build","roles":[{"role":"critic","adapter":"sandbox","model":"opus"},{"role":"implementer","adapter":"sandbox","model":"sonnet"}],"steps":[{"id":"implement","kind":"agent","role":"implementer"}],"guards":{"maxRounds":3},"maxConcurrent":3}"""),
            NODE_STATE to """{"nodeKey":"a","stepId":"implement","round":7,"hops":0,"spend":{},"refs":{}}""",
            ev("""{"kind":"dispatched","nodeKey":"a","stepId":"implement","task":{"adapterId":"sandbox","id":"a:111"},"run":{"kind":"run","id":"bench/a/implement/r0"},"role":"implementer","model":"sonnet","round":0,"generation":0}"""),
            ev("""{"kind":"dispatched","nodeKey":"a","stepId":"critique","task":{"adapterId":"sandbox","id":"a:222"},"run":{"kind":"run","id":"bench/a/critique/r0"},"role":"critic","model":"opus","round":0,"generation":0,"readOnly":true}"""),
            ev("""{"kind":"exited","nodeKey":"a","stepId":"implement","exit":"failed","artifacts":[],"task":{"adapterId":"sandbox","id":"a:111"},"run":{"kind":"run","id":"bench/a/implement/r0"},"spend":{"usd":1.25,"wallClockMs":60000},"summary":"left the report out","reported":"done","commit":{"kind":"commit","id":"github/acme/shed/commit/abc","version":"abc"}}"""),
            ev("""{"kind":"exited","nodeKey":"a","stepId":"critique","exit":"done","artifacts":[],"task":{"adapterId":"sandbox","id":"a:222"},"spend":{"usd":2.5}}"""),
            ev("""{"kind":"pr-opened","nodeKey":"a","stepId":"merge-gate","url":"$pr","pullRequest":{"kind":"pullRequest","id":"github/acme/shed/pull/7"}}"""),
            ev("""{"kind":"reopened","nodeKey":"a","summary":"try again","by":{"kind":"actor","id":"human/mikey"}}"""),
            FACT to """{"kind":"fact-observed","subject":{"kind":"pullRequest","id":"github/acme/shed/pull/7","version":"abc"},"fact":"merged","source":{"ref":{"kind":"source","id":"github/delivery/d2"},"system":"github","uri":"$pr","sha256":"00","retrievedAt":"2026-01-01T03:00:00Z"},"attributes":{"repo":"acme/shed","number":"7","branch":"b/a","base":"main","headSha":"abc"}}""",
        )

    @Test
    fun `what a run was, cost and left comes from the events, not from the work item's state`() {
        project(told)
        val run = one("MATCH (r:Run {key: 'bench/a:111'}) RETURN r") { it[0].asNode().asMap() }
        assertEquals(0L, run["round"], "the event's round, not the 7 the state held")
        assertEquals("bench/a/implement/r0", run["ref"])
        assertEquals("implementer", run["role"])
        assertEquals("sonnet", run["model"])
        assertEquals("failed", run["exit"])
        assertEquals("done", run["reported"])
        assertEquals(1.25, run["usd"])
        assertEquals("left the report out", run["summary"])
        // Cost by role is one query.
        val byRole = driver.session().use { s -> s.run("MATCH (r:Run)-[:by]->(a:Actor) RETURN a.role AS role, sum(r.usd) AS usd ORDER BY role").list { it["role"].asString() to it["usd"].asDouble() } }
        assertEquals(listOf("critic" to 2.5, "implementer" to 1.25), byRole)
    }

    @Test
    fun `the commit a run left is the commit the forge names, so a pull request leads back to the run`() {
        project(told)
        val run = one("MATCH (pr:PullRequest {state: 'merged'})<-[:part_of]-(c:Commit)<-[:produced]-(r:Run) RETURN r.ref") { it[0].asString() }
        assertEquals("bench/a/implement/r0", run)
        assertEquals(1, count("MATCH (:Work {key: 'bench/a'})-[:produced]->(p:PullRequest) WHERE p.openedAt IS NOT NULL RETURN count(p)"))
    }

    @Test
    fun `the work graph, the settings and who reopened are in the graph`() {
        project(told)
        assertEquals("observed", one("MATCH (:Work {key: 'bench/b'})-[d:depends_on]->(:Work {key: 'bench/a', title: 'Slice A'}) RETURN d.basis") { it[0].asString() })
        assertEquals("opus", one("MATCH (:Actor {key: 'agent/critic'})-[s:serves]->(:Engagement {key: 'bench', mode: 'build'}) RETURN s.model") { it[0].asString() })
        assertEquals("human/mikey", one("MATCH (:Event {kind: 'reopened'})-[:by]->(a:Actor) RETURN a.key") { it[0].asString() })
        assertEquals(0, count("MATCH (r:Run) WHERE r.exit IS NULL RETURN count(r)"))
    }

    private fun ask(name: String, vararg more: Pair<String, String>) = store.ask(GraphQuestions.named(name)!!.cypher, mapOf("engagement" to eng) + more)

    @Test
    fun `every named question runs, and answers what it says it answers`() {
        project()
        val nodes = ask("nodes").single()
        assertEquals("my-account", nodes["node"])
        assertEquals("done", nodes["state"])
        assertEquals(4L, nodes["runs"])
        assertEquals(1L, nodes["escalations"])

        val repeated = ask("repeated-failures").single()
        assertEquals(2L, repeated["times"])
        assertEquals("validate", repeated["step"])

        val timeline = ask("timeline", "node" to "my-account")
        assertEquals("dispatched", timeline.first()["kind"])
        assertEquals("gate-cleared", timeline.last()["kind"])

        assertEquals(4, ask("runs", "node" to "my-account").size)
        assertEquals(1L, ask("decisions").single()["overruled"])

        val ruling = ask("rulings", "class" to "api-shape").single()
        assertEquals("overrule", ruling["outcome"])
        assertEquals("bad input", ruling["choice"])
        assertEquals("human/owner", ruling["by"])
        assertEquals(true, ruling["here"])
        assertTrue(ask("stuck").isEmpty(), "a finished work item needs nobody")
        assertTrue(ask("cost").isNotEmpty())
    }

    @Test
    fun `the questions about cost and stuck work read the newer events`() {
        project(told + listOf(ev("""{"kind":"escalated","nodeKey":"a","summary":"no progress on verify->write"}"""), NODE_STATE to """{"nodeKey":"a","stepId":null,"round":1,"hops":2,"spend":{"usd":3.75},"refs":{},"terminal":"escalated","escalatedAt":"verify"}"""))
        val cost = ask("cost")
        assertEquals(listOf("critic" to 2.5, "implementer" to 1.25), cost.map { it["role"] to it["usd"] })
        assertEquals(1L, cost.first { it["role"] == "implementer" }["notDone"])
        val stuck = ask("stuck").single()
        assertEquals("a", stuck["node"])
        assertEquals("verify", stuck["at"])
        assertEquals("no progress on verify->write", stuck["summary"])
    }

    @Test
    fun `a standing rule ratified in one engagement is what another is handed, until it is retired`() {
        val rule = """{"ref":{"kind":"rule","id":"shed/api-shape/1"},"class":"api-shape","scope":{"level":"engagement","ref":{"kind":"engagement","id":"shed"}},"statement":"Check sign-in, then input, then ownership.","turnedOn":["order of checks"],"support":{"rulings":[],"confirm":0,"overrule":0,"exception":0},"authority":"standing","validFrom":"2026-01-01T00:00:00Z"}"""
        val events =
            mutableListOf(
                """{"kind":"rule-proposed","rule":$rule}""",
                """{"kind":"rule-ratified","rule":{"kind":"rule","id":"shed/api-shape/1"},"by":{"kind":"actor","id":"human/owner"}}""",
            )
        fun apply(from: Int) =
            events.drop(from).forEachIndexed { i, body ->
                val position = from + i + 1L
                store.apply(translator.translate(Stored(position, ev(body).first, Instant.parse("2026-01-01T00:00:00Z").plusSeconds(position), "shed", json.readTree(body))), position, 1, 0)
            }
        val standing = GraphQuestions.named("standing-rules")!!.cypher
        store.apply(translator.translate(Stored(1, ev("""{"kind":"rule-proposed","rule":$rule}""").first, Instant.EPOCH, "shed", json.readTree(events[0]))), 1, 1, 0)
        assertTrue(store.ask(standing, mapOf("engagement" to "bench")).isEmpty(), "proposed is not ratified")
        apply(1)
        val row = store.ask(standing, mapOf("engagement" to "bench")).single()
        assertEquals("shed/api-shape/1", row["id"])
        assertEquals("shed", row["engagement"])
        assertEquals("Check sign-in, then input, then ownership.", row["statement"])
        assertTrue(store.ask(standing, mapOf("engagement" to "shed")).isEmpty(), "an engagement's own rules reach it through its ledger, not the graph")
        events += """{"kind":"rule-retired","rule":{"kind":"rule","id":"shed/api-shape/1"},"by":{"kind":"actor","id":"human/owner"},"reason":"superseded"}"""
        apply(2)
        assertTrue(store.ask(standing, mapOf("engagement" to "bench")).isEmpty())
    }

    @Test
    fun `work implements the document it was planned against, a changed document keeps its history, and a decision's citation leads to it`() {
        fun derived(version: String) =
            ev("""{"kind":"graph-derived","derivedFrom":{"id":"engagementPlan","version":"1.4"},"hash":"h-$version","nodes":[{"key":"my-account","dependsOn":[],"specs":[{"ref":{"kind":"spec","id":"toolshed/my-account","version":"$version"},"title":"My Account","path":"slices/my-account.md","partOf":{"kind":"spec","id":"toolshed"}}]}]}""")
        project(listOf(derived("v1")) + story + listOf(derived("v2")))
        val spec = one("MATCH (:Work {key: 'bench/my-account'})-[i:implements]->(s:Spec {key: 'toolshed/my-account'})-[:part_of]->(:Spec {key: 'toolshed'}) RETURN s.title AS title, s.version AS version, s.versions AS versions, i.version AS planned") { it.asMap() }
        assertEquals("My Account", spec["title"])
        assertEquals("v2", spec["version"])
        assertEquals(listOf("v1", "v2"), spec["versions"])
        assertEquals("v2", spec["planned"])
        // The story's decision cites `constitution.md:171`, which is no known document; one that cites the slice document is linked.
        assertEquals(0, count("MATCH (:Decision)-[:cites]->(:Spec) RETURN count(*)"))
        val cited = ev("""{"kind":"decided","nodeKey":"my-account","stepId":"implement","decisions":[{"ref":{"kind":"decision","id":"bench/my-account/first-check","version":"1"},"class":"api-shape","scope":{"level":"node","ref":{"kind":"node","id":"bench/my-account"}},"question":"q","options":[{"id":"a","text":"a"}],"choice":"a","basis":[{"cite":"slices/my-account.md:101"},{"cite":"model/slices/my-account.md:175"}],"confidence":"low","reversibility":"cheap","claimedDependents":[],"madeBy":{"role":"implementer","run":{"kind":"run","id":"x"}},"decidedAt":"2026-01-01T00:00:05Z"}]}""")
        val stored = Stored(900, cited.first, Instant.parse("2026-01-02T00:00:00Z"), eng, json.readTree(cited.second))
        store.apply(translator.translate(stored), 900, 1, 0)
        assertEquals(listOf(101L, 175L), one("MATCH (:Decision {key: 'bench/my-account/first-check'})-[c:cites]->(:Spec {key: 'toolshed/my-account'}) RETURN c.lines") { it[0].asList { v -> v.asLong() } })
        val asked = ask("specs").single()
        assertEquals("toolshed/my-account", asked["spec"])
        assertEquals(2L, asked["versions"])
        assertEquals("done", asked["state"])
        assertEquals(1L, asked["decisions"])
        // From a merged pull request to the document its work was for.
        assertEquals("toolshed/my-account", one("MATCH (:PullRequest {state: 'merged'})<-[:produced]-(:Work)-[:implements]->(s:Spec) RETURN s.key") { it[0].asString() })
    }

    @Test
    fun `the code a node touched is in the graph by name, one node per symbol, and a pull request leads to it`() {
        fun touched(node: String, sha: String) =
            ev("""{"kind":"symbols-touched","nodeKey":"$node","language":"kotlin","base":"main","commit":{"kind":"commit","id":"github/acme/shed/commit/$sha","version":"$sha"},"repo":{"kind":"repo","id":"github/acme/shed"},"files":1,"symbols":[{"ref":{"kind":"symbol","id":"github/acme/shed/shed/Door#open()."},"name":"open","kind":"function","path":"src/Door.kt","lines":[4,6],"within":{"kind":"symbol","id":"github/acme/shed/shed/Door#"}}]}""")
        project(story + listOf(touched("my-account", "abc")))
        val symbol = one("MATCH (:PullRequest {state: 'merged'})<-[:produced]-(w:Work)-[t:touched]->(s:CodeSymbol)-[:within]->(o:CodeSymbol) RETURN s.name AS name, s.kind AS kind, s.path AS path, s.startLine AS line, t.commit AS commit, t.basis AS basis, o.key AS owner") { it.asMap() }
        assertEquals(mapOf("name" to "open", "kind" to "function", "path" to "src/Door.kt", "line" to 4L, "commit" to "abc", "basis" to "observed", "owner" to "github/acme/shed/shed/Door#"), symbol)
        // The commit is the one the forge named as the pull request's head, and the symbol belongs to the repository.
        assertEquals(1, count("MATCH (:PullRequest)<-[:part_of]-(:Commit {sha: 'abc'})-[:touches]->(:CodeSymbol)-[:part_of]->(:Repo {key: 'github/acme/shed'}) RETURN count(*)"))

        // Other work, in another engagement, touches the same function: still one symbol.
        val other = touched("neighbors", "999")
        val stored = Stored(900, other.first, Instant.parse("2026-01-02T00:00:00Z"), "later", json.readTree(other.second))
        store.apply(translator.translate(stored), 900, 1, 0)
        assertEquals(2, count("MATCH (s:CodeSymbol) RETURN count(s)"), "the function and its class")
        val asked = ask("symbols").single()
        assertEquals("my-account", asked["node"])
        assertEquals("open", asked["name"])
        assertEquals(listOf("later/neighbors"), asked["alsoTouchedBy"])
        assertEquals("1 kotlin symbol(s) in 1 file(s)", one("MATCH (e:Event {kind: 'symbols-touched', position: 900}) RETURN e.summary") { it[0].asString() })
    }

    @Test
    fun `an event the graph already holds is not applied again, whoever delivers it`() {
        project()
        val before = store.fingerprint()
        // The processor hands an old event over again: after a restart from an earlier token, say.
        val again = story[2]
        val stored = Stored(3, again.first, Instant.parse("2026-01-01T00:02:00Z"), eng, json.readTree(again.second))
        assertEquals(false, store.apply(translator.translate(stored), 3, 1, 0))
        assertEquals(before, store.fingerprint())
        assertEquals(story.size.toLong(), store.position(), "and the position does not go back")
        assertEquals(true, store.apply(emptyList(), story.size + 1L, 0, 1), "the next one is taken")
    }

    @Test
    fun `an event with no engagement that is not a fact writes nothing`() {
        assertTrue(translator.translate(Stored(1, NODE_STATE, Instant.EPOCH, null, json.readTree("""{"nodeKey":"x"}"""))).isEmpty())
    }
}
