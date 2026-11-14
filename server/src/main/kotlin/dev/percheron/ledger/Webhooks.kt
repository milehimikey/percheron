package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.beans.factory.annotation.Value
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.stereotype.Component
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestHeader
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import java.security.MessageDigest
import java.time.Instant
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * One outside system's deliveries, turned into facts. A translator is
 * deterministic code: it proves the sender, names the delivery, and copies out
 * typed fields. Free text a stranger could have written (titles, descriptions,
 * comments) is never copied, because a fact may end up in front of an agent.
 */
interface WebhookTranslator {
    /** The path segment: deliveries arrive at `/v1/webhooks/<system>`. */
    val system: String

    /** False until the operator has supplied this system's secret. An unconfigured system refuses everything. */
    val configured: Boolean

    fun verify(headers: HttpHeaders, body: ByteArray): Boolean

    /** The sender's own id for this delivery, the same on a retry. */
    fun deliveryId(headers: HttpHeaders): String?

    /** No facts is a fine answer: most deliveries are about things percheron does not track. */
    fun translate(headers: HttpHeaders, body: ByteArray, deliveryId: String, at: Instant): List<TranslatedFact>
}

fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

fun sha256(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

/** GitHub's `X-Hub-Signature-256`: `sha256=` and the hex HMAC-SHA256 of the raw body, compared in constant time. */
fun githubSignatureMatches(secret: String, body: ByteArray, header: String?): Boolean {
    if (secret.isEmpty() || header == null) return false
    val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(secret.toByteArray(), "HmacSHA256")) }
    val expected = "sha256=" + hex(mac.doFinal(body))
    return MessageDigest.isEqual(expected.toByteArray(), header.trim().toByteArray())
}

private val REPO = Regex("^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
private val SHA = Regex("^[0-9a-f]{40,64}$")

/**
 * GitHub. Today one fact: a pull request was closed, merged or not. The
 * subject is the pull request, and the fact can also be found by its head
 * branch, since that is the name a percheron node knows its work by.
 */
@Component
class GithubTranslator(
    @Value("\${percheron.github.webhook-secret:}") private val secret: String,
    private val json: ObjectMapper,
) : WebhookTranslator {
    override val system = "github"
    override val configured get() = secret.isNotEmpty()

    override fun verify(headers: HttpHeaders, body: ByteArray) = githubSignatureMatches(secret, body, headers.getFirst("X-Hub-Signature-256"))

    override fun deliveryId(headers: HttpHeaders): String? = headers.getFirst("X-GitHub-Delivery")?.takeIf { it.isNotBlank() && it.length <= 100 }

    override fun translate(headers: HttpHeaders, body: ByteArray, deliveryId: String, at: Instant): List<TranslatedFact> {
        if (headers.getFirst("X-GitHub-Event") != "pull_request") return emptyList()
        val payload = json.readTree(body)
        if (payload["action"]?.asText() != "closed") return emptyList()
        val pr = payload["pull_request"] ?: return emptyList()
        val repo = payload["repository"]?.get("full_name")?.asText()?.takeIf { REPO.matches(it) } ?: return emptyList()
        val number = pr["number"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val branch = pr["head"]?.get("ref")?.asText()?.takeIf { it.isNotEmpty() && it.length <= 255 } ?: return emptyList()
        val headSha = pr["head"]?.get("sha")?.asText()?.takeIf { SHA.matches(it) } ?: return emptyList()
        val base = pr["base"]?.get("ref")?.asText()?.takeIf { it.length <= 255 } ?: ""
        val merged = pr["merged"]?.asBoolean() == true
        val mergeCommit = pr["merge_commit_sha"]?.asText()?.takeIf { merged && SHA.matches(it) }

        val id = "github/$repo/pull/$number"
        val event = json.createObjectNode()
        event.put("kind", "fact-observed")
        event.putObject("subject").put("kind", "pullRequest").put("id", id).put("version", headSha)
        event.put("fact", if (merged) "merged" else "closed")
        val source = event.putObject("source")
        source.putObject("ref").put("kind", "source").put("id", "github/delivery/$deliveryId")
        source.put("system", "github")
        source.put("uri", "https://github.com/$repo/pull/$number") // built here, not read from the payload
        source.put("sha256", sha256(body))
        mergeCommit?.let { source.put("versionMarker", it) }
        source.put("retrievedAt", at.toString())
        val attributes = event.putObject("attributes")
        attributes.put("repo", repo).put("number", number.toString()).put("branch", branch).put("base", base).put("headSha", headSha)
        mergeCommit?.let { attributes.put("mergeCommit", it) }
        return listOf(TranslatedFact(listOf(id, "github/$repo/branch/$branch"), event))
    }
}

/**
 * Where outside systems deliver, and where a controller asks what has been
 * seen. A delivery is checked in this order: is the system known and
 * configured, is the signature right, has it been seen before. Only then is it
 * read.
 */
@RestController
class WebhookController(
    translators: List<WebhookTranslator>,
    private val facts: FactStore,
) {
    private val bySystem = translators.associateBy { it.system }

    @PostMapping("/v1/webhooks/{system}")
    fun deliver(@PathVariable system: String, @RequestHeader headers: HttpHeaders, @RequestBody body: ByteArray): ResponseEntity<Map<String, Any>> {
        val translator = bySystem[system] ?: return answer(HttpStatus.NOT_FOUND, "error" to "no translator for \"$system\"")
        if (!translator.configured) return answer(HttpStatus.SERVICE_UNAVAILABLE, "error" to "no webhook secret is configured for $system")
        if (!translator.verify(headers, body)) return answer(HttpStatus.UNAUTHORIZED, "error" to "the signature does not match")
        val deliveryId = translator.deliveryId(headers) ?: return answer(HttpStatus.BAD_REQUEST, "error" to "the delivery has no id")
        val translated =
            try {
                translator.translate(headers, body, deliveryId, Instant.now())
            } catch (e: com.fasterxml.jackson.core.JacksonException) {
                return answer(HttpStatus.BAD_REQUEST, "error" to "the body is not JSON")
            }
        if (translated.isEmpty()) return answer(HttpStatus.OK, "recorded" to 0)
        return if (facts.record(system, deliveryId, translated)) {
            answer(HttpStatus.OK, "recorded" to translated.size)
        } else {
            answer(HttpStatus.OK, "recorded" to 0, "duplicate" to true)
        }
    }

    @GetMapping("/v1/facts")
    fun about(@RequestParam subject: String): Map<String, List<JsonNode>> = mapOf("facts" to facts.about(subject))

    private fun answer(status: HttpStatus, vararg body: Pair<String, Any>) = ResponseEntity.status(status).body(mapOf(*body))
}
