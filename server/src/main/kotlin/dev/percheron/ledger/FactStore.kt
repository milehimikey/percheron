package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.stereotype.Component
import java.time.Instant

const val FACT = "percheron.fact"

/**
 * One thing a translator saw happen in an outside system. `event` is a
 * percheron `fact-observed` ledger event. `subjects` are the ids it can be
 * asked for by: a pull request is found by its number and by its branch.
 */
data class TranslatedFact(val subjects: List<String>, val event: JsonNode)

/**
 * Facts from outside systems, kept apart from any engagement: a pull request
 * is merged whether or not an engagement is waiting on it, and the delivery
 * that says so does not know which engagement cares.
 *
 * Every fact is one event tagged with each of its subjects and with the
 * delivery it came from. The delivery tag is what makes a redelivery harmless:
 * the write carries the condition "nothing tagged with this delivery exists",
 * so the store itself refuses the second copy.
 */
@Component
class FactStore(
    private val log: EventLog,
    private val json: ObjectMapper,
) {
    /** False when this delivery was recorded before. */
    fun record(system: String, deliveryId: String, facts: List<TranslatedFact>): Boolean {
        if (facts.isEmpty()) return true
        val delivery = tagOf(Tags.DELIVERY, "$system/$deliveryId")
        val at = Instant.now().toString()
        val events =
            facts.map { fact ->
                NewEvent(FACT, fact.subjects.map { tagOf(Tags.SUBJECT, it) }.toSet() + delivery, json.writeValueAsBytes(fact.event), mapOf(AT_METADATA to at))
            }
        return log.append(events, Unless(delivery, null)) != null
    }

    /** Every fact about one subject, oldest first, as ledger event records. */
    fun about(subject: String): List<JsonNode> =
        log.read(tagOf(Tags.SUBJECT, subject)).events.filter { it.type == FACT }.map { recordOf(json, it) }
}
