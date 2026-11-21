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

    @Test
    fun `an event with no engagement that is not a fact writes nothing`() {
        assertTrue(translator.translate(Stored(1, NODE_STATE, Instant.EPOCH, null, json.readTree("""{"nodeKey":"x"}"""))).isEmpty())
    }
}
