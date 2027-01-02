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
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException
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

/** An account name as GitHub forms them, with the suffix it gives an app's account. */
private val LOGIN = Regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\\[bot])?$")

/** An app's slug, such as `github-actions`. */
private val SLUG = Regex("^[a-z0-9][a-z0-9-]{0,99}$")

/** Longer than any job's name; a name beyond it is not hashed, and the check is then one no spec can name. */
private const val MAX_CHECK_NAME = 255

/** What a finished check run concluded, as the fact it becomes. Anything else (cancelled, stale, action_required) says nothing about the work. */
private val CONCLUSIONS =
    mapOf(
        "success" to "checks-passed",
        "neutral" to "checks-passed",
        "skipped" to "checks-passed",
        "failure" to "checks-failed",
        "timed_out" to "checks-failed",
        "startup_failure" to "checks-failed",
    )

/**
 * What a commit status says, as the fact it becomes. `error` is the reporting system saying it could not finish,
 * which GitHub's branch protection also counts as not passed. `pending` is a report still to come.
 */
private val STATES = mapOf("success" to "checks-passed", "failure" to "checks-failed", "error" to "checks-failed")

/**
 * Which kind of report a `checks-passed` or `checks-failed` fact is, in its `report` attribute: words of this
 * code, chosen by which event the delivery was and never read from it. Only an app can create a check run; any
 * user who can write to the repository can set a commit status. A reader keeps the two apart, so that neither
 * can stand in for the other under one name.
 */
/**
 * A status context as GitHub compares one. Its REST documentation says of `context`: "This field is
 * case-insensitive". A check run's name is not folded: the documentation does not say its case is ignored.
 */
fun foldContext(context: String): String = context.lowercase(java.util.Locale.ROOT)

private const val REPORT_CHECK_RUN = "check-run"
private const val REPORT_STATUS = "status"

/** What happened to a pull request that says which commit it is on, as the fact it becomes. */
private val HEAD_ACTIONS = mapOf("opened" to "opened", "reopened" to "opened", "synchronize" to "head-moved")

/**
 * A delivery's id as GitHub writes one: a GUID. The header is not under the signature and the id is kept in the
 * fact, where a person or an agent may read it, so nothing that could be words is let through.
 */
private val DELIVERY_ID = Regex("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")

/** What a review says, as the fact it becomes. A review that only comments is not a verdict. */
private val REVIEWS = mapOf("changes_requested" to "changes-requested", "approved" to "approved")

/** More pull requests than this on one commit is not a shape percheron makes; the rest are left out. */
private const val MAX_PULLS = 10

/**
 * GitHub. What a delivery can become:
 *
 *   pull_request, closed            `merged` or `closed`
 *   pull_request, opened, reopened  `opened`
 *   pull_request, synchronize       `head-moved`
 *   check_run, completed            `checks-passed` or `checks-failed` with `report: check-run`, one per check run
 *   status                          `checks-passed` or `checks-failed` with `report: status`, one per report of a context
 *   pull_request_review, submitted  `changes-requested` or `approved`
 *   pull_request_review, dismissed  `review-dismissed`
 *
 * A fact can be found by its pull request and by the head branch, since the
 * branch is the name a percheron node knows its work by. A check run belongs
 * to a commit, so its fact is found by the commit as well, and a commit
 * status by the commit and by each branch whose head it is. A reader who
 * knows which commit a pull request is on (an `opened` or `head-moved` fact
 * says so) finds that commit's checks by the commit, which is the only way
 * to the checks of a pull request from a fork and to every commit status.
 *
 * A fact carries `happenedAt` where the delivery says when the thing
 * happened. Deliveries can arrive late or out of order (one sent again after
 * the service was down), so a reader orders facts by that and not by arrival.
 * It is not always the forge's own clock: a check run's `completed_at` is
 * written by whoever made the run. It is kept as the delivery gave it, and a
 * reader believes it no later than the time the fact was recorded.
 *
 * Each fact is one observation and nothing is added up here: whether every
 * check of a commit has passed, or whether a request for changes still
 * stands, is for the reader of the facts to work out, because it depends on
 * which checks an engagement counts.
 */
@Component
class GithubTranslator(
    @Value("\${percheron.github.webhook-secret:}") private val secret: String,
    private val json: ObjectMapper,
) : WebhookTranslator {
    override val system = "github"
    override val configured get() = secret.isNotEmpty()

    override fun verify(headers: HttpHeaders, body: ByteArray) = githubSignatureMatches(secret, body, headers.getFirst("X-Hub-Signature-256"))

    override fun deliveryId(headers: HttpHeaders): String? = headers.getFirst("X-GitHub-Delivery")?.trim()?.takeIf { DELIVERY_ID.matches(it) }

    override fun translate(headers: HttpHeaders, body: ByteArray, deliveryId: String, at: Instant): List<TranslatedFact> {
        val translate: (JsonNode, String, Delivery) -> List<TranslatedFact> =
            when (headers.getFirst("X-GitHub-Event")) {
                "pull_request" -> ::pullRequest
                "check_run" -> ::checkRunCompleted
                "status" -> ::statusReported
                "pull_request_review" -> ::reviewed
                else -> return emptyList()
            }
        val payload = json.readTree(body)
        val repo = payload["repository"]?.get("full_name")?.asText()?.takeIf { REPO.matches(it) } ?: return emptyList()
        return translate(payload, repo, Delivery(deliveryId, at, sha256(body)))
    }

    private class Delivery(val id: String, val at: Instant, val bodySha256: String)

    private fun pullRequest(payload: JsonNode, repo: String, delivery: Delivery): List<TranslatedFact> =
        when (val action = payload["action"]?.asText()) {
            "closed" -> pullRequestClosed(payload, repo, delivery)
            in HEAD_ACTIONS -> pullRequestHead(payload, repo, delivery, HEAD_ACTIONS.getValue(action!!))
            else -> emptyList()
        }

    /**
     * A pull request was opened, opened again, or its branch was pushed to.
     * What the fact is for is `headSha`: the commit the pull request is on,
     * which is how a check that names no pull request is joined to one.
     *
     * A pull request from a fork is found by its number only: see
     * `pullRequestSubjects`.
     */
    private fun pullRequestHead(payload: JsonNode, repo: String, delivery: Delivery, what: String): List<TranslatedFact> {
        val pr = payload["pull_request"] ?: return emptyList()
        val number = pr["number"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val branch = branchName(pr["head"]?.get("ref")) ?: return emptyList()
        val headSha = sha(pr["head"]?.get("sha")) ?: return emptyList()
        val base = pr["base"]?.get("ref")?.asText()?.takeIf { it.length <= 255 } ?: ""

        val id = "github/$repo/pull/$number"
        val event = fact(what, "pullRequest", id, headSha, "https://github.com/$repo/pull/$number", delivery)
        val attributes = event.putObject("attributes")
        attributes.put("repo", repo).put("number", number.toString()).put("base", base).put("headSha", headSha)
        instant(pr["updated_at"])?.let { attributes.put("happenedAt", it) }
        return listOf(TranslatedFact(pullRequestSubjects(pr, repo, id, branch, attributes), event))
    }

    /**
     * What a fact about a pull request is found by, and whether it names the
     * branch. A pull request from this repository is found by its number and
     * by its head branch, which is the name a percheron node knows its work
     * by. One from a fork is found by its number only: its branch is in
     * another repository, and a branch of the same name here is another
     * thing, so a gate that waits on that branch must not hear of it. The
     * fork's owner words the branch's name, so the fact leaves it out and
     * says `fork` instead. A pull request whose head repository is gone (the
     * fork was deleted) is treated as one from a fork.
     */
    private fun pullRequestSubjects(pr: JsonNode, repo: String, id: String, branch: String, attributes: com.fasterxml.jackson.databind.node.ObjectNode): List<String> {
        val sameRepo = pr["head"]?.get("repo")?.get("full_name")?.takeIf { it.isTextual }?.asText() == repo
        if (sameRepo) attributes.put("branch", branch) else attributes.put("fork", "true")
        return listOfNotNull(id, "github/$repo/branch/$branch".takeIf { sameRepo })
    }

    private fun pullRequestClosed(payload: JsonNode, repo: String, delivery: Delivery): List<TranslatedFact> {
        val pr = payload["pull_request"] ?: return emptyList()
        val number = pr["number"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val branch = branchName(pr["head"]?.get("ref")) ?: return emptyList()
        val headSha = sha(pr["head"]?.get("sha")) ?: return emptyList()
        val base = pr["base"]?.get("ref")?.asText()?.takeIf { it.length <= 255 } ?: ""
        val merged = pr["merged"]?.asBoolean() == true
        val mergeCommit = sha(pr["merge_commit_sha"]).takeIf { merged }

        val id = "github/$repo/pull/$number"
        val event = fact(if (merged) "merged" else "closed", "pullRequest", id, headSha, "https://github.com/$repo/pull/$number", delivery, mergeCommit)
        val attributes = event.putObject("attributes")
        attributes.put("repo", repo).put("number", number.toString()).put("base", base).put("headSha", headSha)
        mergeCommit?.let { attributes.put("mergeCommit", it) }
        return listOf(TranslatedFact(pullRequestSubjects(pr, repo, id, branch, attributes), event))
    }

    /**
     * A check run finished. Repository webhooks are sent `created` and
     * `completed` only, so a check that is run again arrives as a second
     * `completed` for the same name and commit, and the newer one is the
     * check's standing.
     *
     * GitHub lists the pull requests of the run's branch, and only those in
     * the repository itself: for a push to a fork the list is empty and the
     * branch is null, and then the fact is found by its commit alone. Whoever
     * reads about such a pull request asks for its head commit as well. A run
     * that finishes after its branch has moved on is found by its commit
     * alone too, so whoever asks about the pull request or the branch is
     * told only about the commit it is on.
     */
    private fun checkRunCompleted(payload: JsonNode, repo: String, delivery: Delivery): List<TranslatedFact> {
        if (payload["action"]?.asText() != "completed") return emptyList()
        val run = payload["check_run"] ?: return emptyList()
        if (run["status"]?.asText() != "completed") return emptyList()
        val conclusion = run["conclusion"]?.asText() ?: return emptyList()
        val what = CONCLUSIONS[conclusion] ?: return emptyList()
        val runId = run["id"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val headSha = sha(run["head_sha"]) ?: return emptyList()
        val branch = branchName(run["check_suite"]?.get("head_branch"))
        val listed = run["pull_requests"]?.takeIf { it.isArray }?.toList() ?: emptyList()
        val pulls =
            listed
                .filter { sha(it["head"]?.get("sha")) == headSha }
                .mapNotNull { it["number"]?.takeIf { n -> n.isIntegralNumber }?.asLong() }
                .distinct()
                .take(MAX_PULLS)

        val id = "github/$repo/commit/$headSha"
        val event = fact(what, "commit", id, headSha, "https://github.com/$repo/runs/$runId", delivery)
        val attributes = event.putObject("attributes")
        attributes.put("repo", repo).put("headSha", headSha).put("report", REPORT_CHECK_RUN).put("conclusion", conclusion).put("runId", runId.toString())
        // A check's name is worded by whoever wrote the workflow, and any words fit in one. So the name is not
        // carried: its hash is, and a spec that names the check runs it counts is compared by hash.
        run["name"]?.takeIf { it.isTextual }?.asText()?.takeIf { it.isNotEmpty() && it.length <= MAX_CHECK_NAME }?.let { attributes.put("checkSha256", sha256(it.toByteArray())) }
        run["app"]?.get("slug")?.asText()?.takeIf { SLUG.matches(it) }?.let { attributes.put("app", it) }
        branch?.let { attributes.put("branch", it) }
        instant(run["completed_at"])?.let { attributes.put("happenedAt", it) }
        if (pulls.isNotEmpty()) attributes.put("pulls", pulls.joinToString(","))
        // Pull requests are listed and none is on this commit: the branch has moved on, and this run is about what it was.
        val current = listed.isEmpty() || pulls.isNotEmpty()
        val subjects = listOf(id) + pulls.map { "github/$repo/pull/$it" } + listOfNotNull(branch?.takeIf { current }?.let { "github/$repo/branch/$it" })
        return listOf(TranslatedFact(subjects, event))
    }

    /**
     * A commit status: the older way a CI system reports on a commit, and
     * the only way some do (Jenkins, some hosted services). Each delivery is
     * one report of one `context` on one commit, and a context reported again
     * stands as its newest report says. A status becomes a fact of the same
     * name as a finished check run's, told apart by `report`: `status` here,
     * `check-run` there. Its `context` is folded to lower case and hashed
     * into `checkSha256` as a check run's name is, but the two are not one
     * namespace: a reader
     * compares a status only with the contexts a spec lists as statuses, and
     * a status never stands over a check run of the same name.
     *
     * A status names a commit and no pull request. The delivery lists up to
     * ten branches of this repository that hold the commit; the fact is found
     * by those whose head it is, and by the commit. `description` and
     * `target_url` are worded by the reporting system and are not read.
     */
    private fun statusReported(payload: JsonNode, repo: String, delivery: Delivery): List<TranslatedFact> {
        val state = payload["state"]?.takeIf { it.isTextual }?.asText() ?: return emptyList()
        val what = STATES[state] ?: return emptyList()
        val statusId = payload["id"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val headSha = sha(payload["sha"]) ?: return emptyList()
        val branches =
            (payload["branches"]?.takeIf { it.isArray }?.toList() ?: emptyList())
                .filter { sha(it["commit"]?.get("sha")) == headSha }
                .mapNotNull { branchName(it["name"]) }
                .distinct()
                .take(MAX_PULLS)

        val id = "github/$repo/commit/$headSha"
        // A status has no page of its own, and the link it carries is the reporting system's: the commit's page lists its statuses.
        val event = fact(what, "commit", id, headSha, "https://github.com/$repo/commit/$headSha", delivery)
        val attributes = event.putObject("attributes")
        attributes.put("repo", repo).put("headSha", headSha).put("report", REPORT_STATUS).put("conclusion", state).put("statusId", statusId.toString())
        // GitHub compares a status's context without regard to case, so it is folded before it is hashed: `CI/Build`
        // and `ci/build` are one context here as they are there. A reader folds the contexts a spec names the same way.
        payload["context"]?.takeIf { it.isTextual }?.asText()?.takeIf { it.isNotEmpty() && it.length <= MAX_CHECK_NAME }?.let { attributes.put("checkSha256", sha256(foldContext(it).toByteArray())) }
        (instant(payload["updated_at"]) ?: instant(payload["created_at"]))?.let { attributes.put("happenedAt", it) }
        return listOf(TranslatedFact(listOf(id) + branches.map { "github/$repo/branch/$it" }, event))
    }

    /**
     * A review was handed in or dismissed. The review's words are not read.
     * `reviewId` is the same on the review and on its dismissal, which is how
     * a reader tells that a request for changes no longer stands.
     *
     * A pull request from a fork is found by its number only: see
     * `pullRequestSubjects`.
     */
    private fun reviewed(payload: JsonNode, repo: String, delivery: Delivery): List<TranslatedFact> {
        val action = payload["action"]?.asText()
        val review = payload["review"] ?: return emptyList()
        val what =
            when (action) {
                "submitted" -> REVIEWS[review["state"]?.asText()?.lowercase()]
                "dismissed" -> "review-dismissed"
                else -> null
            } ?: return emptyList()
        val pr = payload["pull_request"] ?: return emptyList()
        val number = pr["number"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val reviewId = review["id"]?.takeIf { it.isIntegralNumber }?.asLong() ?: return emptyList()
        val headSha = sha(pr["head"]?.get("sha")) ?: return emptyList()
        val branch = branchName(pr["head"]?.get("ref")) ?: return emptyList()
        val base = pr["base"]?.get("ref")?.asText()?.takeIf { it.length <= 255 } ?: ""
        val reviewedSha = sha(review["commit_id"])

        val id = "github/$repo/pull/$number"
        val event = fact(what, "pullRequest", id, headSha, "https://github.com/$repo/pull/$number#pullrequestreview-$reviewId", delivery)
        val attributes = event.putObject("attributes")
        attributes.put("repo", repo).put("number", number.toString()).put("base", base).put("headSha", headSha).put("reviewId", reviewId.toString())
        reviewedSha?.let { attributes.put("reviewedSha", it) }
        // A dismissal carries no time of its own: the review's is when it was handed in.
        if (action == "submitted") instant(review["submitted_at"])?.let { attributes.put("happenedAt", it) }
        review["user"]?.get("login")?.asText()?.takeIf { LOGIN.matches(it) }?.let { attributes.put("reviewer", it) }
        return listOf(TranslatedFact(pullRequestSubjects(pr, repo, id, branch, attributes), event))
    }

    private fun sha(node: JsonNode?): String? = node?.takeIf { it.isTextual }?.asText()?.takeIf { SHA.matches(it) }

    /** A time as the payload gives it (`2019-05-15T15:20:55Z`, or with an offset), rewritten by this code; anything else is left out. */
    private fun instant(node: JsonNode?): String? =
        node?.takeIf { it.isTextual }?.asText()?.takeIf { it.length <= 40 }?.let {
            try {
                OffsetDateTime.parse(it).toInstant().toString()
            } catch (e: DateTimeParseException) {
                null
            }
        }

    private fun branchName(node: JsonNode?): String? = node?.takeIf { it.isTextual }?.asText()?.takeIf { it.isNotEmpty() && it.length <= 255 }

    /** The part every fact has. `uri` is built here, never read from the payload. */
    private fun fact(what: String, subjectKind: String, subjectId: String, version: String, uri: String, delivery: Delivery, versionMarker: String? = null) =
        json.createObjectNode().apply {
            put("kind", "fact-observed")
            putObject("subject").put("kind", subjectKind).put("id", subjectId).put("version", version)
            put("fact", what)
            putObject("source").apply {
                putObject("ref").put("kind", "source").put("id", "github/delivery/${delivery.id}")
                put("system", "github")
                put("uri", uri)
                put("sha256", delivery.bodySha256)
                versionMarker?.let { put("versionMarker", it) }
                put("retrievedAt", delivery.at.toString())
            }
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
