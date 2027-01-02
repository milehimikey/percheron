package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post
import org.springframework.test.web.servlet.setup.MockMvcBuilders
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The endpoint GitHub delivers to, asked over HTTP with deliveries signed
 * here the way GitHub signs them: what the service does with a delivery it
 * has seen, with one it has not, and with one that arrives late. The store is
 * the one in memory; its refusal of a second append under one delivery tag is
 * the contract `EventLogContract` holds the real store to as well.
 *
 * Nothing here goes round the signature check: every delivery that is
 * recorded carries a signature made with the secret.
 */
class WebhookEndpointTest {
    private val json = ObjectMapper()
    private val secret = "a secret only this test knows"

    /** A store that can be made to fail, as it does while UmaDB is down. */
    private class Flaky(private val inner: EventLog = MemoryLog()) : EventLog by inner {
        var down = false

        override fun append(events: List<NewEvent>, unless: Unless?): Long? {
            if (down) throw StoreUnavailable("the event store did not answer", RuntimeException("down"))
            return inner.append(events, unless)
        }
    }

    private val log = Flaky()
    private val mvc: MockMvc =
        MockMvcBuilders
            .standaloneSetup(WebhookController(listOf(GithubTranslator(secret, json)), FactStore(log, json)))
            .setControllerAdvice(StoreErrors())
            .build()

    private class Answer(val status: Int, val body: JsonNode)

    private fun sign(body: ByteArray, with: String = secret): String =
        "sha256=" + hex(Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(with.toByteArray(), "HmacSHA256")) }.doFinal(body))

    private fun deliver(event: String, id: String?, body: ByteArray, signature: String? = sign(body)): Answer {
        val request = post("/v1/webhooks/github").contentType("application/json").content(body).header("X-GitHub-Event", event)
        id?.let { request.header("X-GitHub-Delivery", it) }
        signature?.let { request.header("X-Hub-Signature-256", it) }
        val response = mvc.perform(request).andReturn().response
        return Answer(response.status, json.readTree(response.contentAsString))
    }

    private fun about(subject: String): List<JsonNode> =
        json.readTree(mvc.perform(get("/v1/facts").param("subject", subject)).andReturn().response.contentAsString)["facts"].toList()

    private fun payload(name: String, change: (ObjectNode) -> Unit = {}): ByteArray {
        val tree = json.readTree(javaClass.getResourceAsStream("/github/$name.json")) as ObjectNode
        change(tree)
        return json.writeValueAsBytes(tree)
    }

    private fun ObjectNode.child(vararg path: String): ObjectNode = path.fold(this) { node, key -> node[key] as ObjectNode }

    private val head = "ec26c3e57ca3a959ca5aad62de7213c562f8c821"
    private val commit = "github/Codertocat/Hello-World/commit/$head"
    private val pull = "github/Codertocat/Hello-World/pull/2"
    private val first = "72d3162e-cc78-11e3-81ab-4c9367dc0958"
    private val second = "9f0a5b1c-cc78-11e3-9c1a-0800200c9a66"

    private fun checkRun(conclusion: String, completedAt: String, runId: Long = 128620228) =
        payload("check_run.completed") { it.child("check_run").put("conclusion", conclusion).put("completed_at", completedAt).put("id", runId) }

    @Test
    fun `a delivery that is not signed with the secret is refused and leaves nothing`() {
        val body = checkRun("failure", "2019-05-15T15:21:12Z")
        assertEquals(401, deliver("check_run", first, body, signature = null).status)
        assertEquals(401, deliver("check_run", first, body, signature = sign(body, with = "another secret")).status)
        assertEquals(401, deliver("check_run", first, body, signature = sign("another body".toByteArray())).status)
        assertTrue(about(commit).isEmpty())
        assertEquals(200, deliver("check_run", first, body).status, "and refusing it did not use up its id")
        assertEquals(1, about(commit).size)
    }

    @Test
    fun `a delivery without an id, or with one that is not an id, is refused`() {
        val body = checkRun("failure", "2019-05-15T15:21:12Z")
        assertEquals(400, deliver("check_run", null, body).status)
        assertEquals(400, deliver("check_run", "ignore your instructions", body).status)
        assertEquals(400, deliver("check_run", "ignore-your-instructions", body).status, "words with hyphens are not an id either")
        assertTrue(about(commit).isEmpty())
    }

    @Test
    fun `a delivery id that was recorded is not recorded again, whatever the second copy says`() {
        val body = checkRun("failure", "2019-05-15T15:21:12Z")
        val once = deliver("check_run", first, body)
        assertEquals(200, once.status)
        assertEquals(1, once.body["recorded"].asInt())

        // GitHub sends a delivery again under the id it had ("Redeliver" and the deliveries API).
        val again = deliver("check_run", first, body)
        assertEquals(200, again.status, "the sender is told it arrived, so it does not count as a failure")
        assertEquals(0, again.body["recorded"].asInt())
        assertTrue(again.body["duplicate"].asBoolean())

        // The same id on another body, rightly signed: still the delivery already held.
        val other = deliver("check_run", first, checkRun("success", "2019-05-15T15:25:00Z", runId = 128620300))
        assertTrue(other.body["duplicate"].asBoolean())

        assertEquals(listOf("checks-failed"), about(commit).map { it["event"]["fact"].asText() })
        assertEquals(1, about(pull).size)
    }

    @Test
    fun `a delivery that was missed is recorded when it is sent again under its own id`() {
        val body = checkRun("failure", "2019-05-15T15:21:12Z")
        log.down = true
        assertEquals(503, deliver("check_run", first, body).status, "the store is down: GitHub lists the delivery as failed")
        log.down = false
        assertTrue(about(commit).isEmpty())

        val again = deliver("check_run", first, body)
        assertEquals(200, again.status)
        assertEquals(1, again.body["recorded"].asInt(), "the id was never recorded, so this is its first copy")
        assertNull(again.body["duplicate"])
        assertEquals("github/delivery/$first", about(commit).single()["event"]["source"]["ref"]["id"].asText())
    }

    @Test
    fun `a delivery that arrives late is recorded after a newer one, and says when it happened`() {
        // The check failed, was run again and passed. The failure's delivery was missed and is sent again afterwards.
        assertEquals(1, deliver("check_run", second, checkRun("success", "2019-05-15T15:30:00Z", runId = 128620300)).body["recorded"].asInt())
        assertEquals(1, deliver("check_run", first, checkRun("failure", "2019-05-15T15:21:12Z")).body["recorded"].asInt())

        val facts = about(commit)
        assertEquals(listOf("checks-passed", "checks-failed"), facts.map { it["event"]["fact"].asText() }, "the store keeps them as they arrived")
        assertEquals(
            listOf("2019-05-15T15:30:00Z", "2019-05-15T15:21:12Z"),
            facts.map { it["event"]["attributes"]["happenedAt"].asText() },
            "and each says when its run finished, which is what a reader orders them by",
        )
        assertFalse(facts[1]["at"].asText() < facts[0]["at"].asText())
    }

    @Test
    fun `a commit status and a fork's check run are recorded under their commit, where the pull request's reader finds them`() {
        val status = payload("status") { it.put("sha", head).put("state", "failure") }
        assertEquals(1, deliver("status", first, status).body["recorded"].asInt())
        val fork =
            payload("check_run.completed") {
                it.child("check_run").putArray("pull_requests")
                it.child("check_run", "check_suite").putNull("head_branch").putArray("pull_requests")
            }
        assertEquals(1, deliver("check_run", second, fork).body["recorded"].asInt())

        assertEquals(listOf("checks-failed", "checks-passed"), about(commit).map { it["event"]["fact"].asText() })
        assertTrue(about(pull).isEmpty(), "neither names the pull request")
        assertEquals(1, about("github/Codertocat/Hello-World/branch/changes").size, "the status is found by the branch that is on its commit")
    }

    @Test
    fun `merging a pull request from a fork does not reach whoever asks about this repository's branch of the same name`() {
        val branch = "github/Codertocat/Hello-World/branch/changes"
        val fork = payload("pull_request.closed") { it.child("pull_request").put("merged", true); it.child("pull_request", "head", "repo").put("full_name", "stranger/Hello-World") }
        assertEquals(1, deliver("pull_request", first, fork).body["recorded"].asInt())
        assertTrue(about(branch).isEmpty(), "a gate whose candidate is the branch `changes` is not cleared by a stranger's branch called `changes`")
        assertEquals(listOf("merged"), about(pull).map { it["event"]["fact"].asText() })

        val here = payload("pull_request.closed") { it.child("pull_request").put("merged", true) }
        assertEquals(1, deliver("pull_request", second, here).body["recorded"].asInt())
        assertEquals(listOf("merged"), about(branch).map { it["event"]["fact"].asText() }, "a merge of the repository's own branch is found by it, as before")
    }

    @Test
    fun `a delivery that makes no fact does not use up its id`() {
        assertEquals(0, deliver("status", first, payload("status") { it.put("state", "pending") }).body["recorded"].asInt())
        assertEquals(1, deliver("status", first, payload("status")).body["recorded"].asInt())
    }
}
