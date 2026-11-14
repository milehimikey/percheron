package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.common.configuration.Configuration
import org.axonframework.eventsourcing.eventstore.AppendCondition
import org.axonframework.eventsourcing.eventstore.AppendEventsTransactionRejectedException
import org.axonframework.eventsourcing.eventstore.ConsistencyMarker
import org.axonframework.eventsourcing.eventstore.EventStorageEngine
import org.axonframework.eventsourcing.eventstore.GenericTaggedEventMessage
import org.axonframework.eventsourcing.eventstore.SourcingCondition
import org.axonframework.messaging.core.MessageType
import org.axonframework.messaging.eventhandling.GenericEventMessage
import org.axonframework.messaging.eventstreaming.EventCriteria
import org.axonframework.messaging.eventstreaming.Tag
import org.springframework.stereotype.Component
import java.util.concurrent.ExecutionException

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
    configuration: Configuration,
    private val json: ObjectMapper,
) {
    private val engine: EventStorageEngine = configuration.getComponent(EventStorageEngine::class.java)

    /** False when this delivery was recorded before. */
    fun record(system: String, deliveryId: String, facts: List<TranslatedFact>): Boolean {
        if (facts.isEmpty()) return true
        val delivery = Tag.of(Tags.DELIVERY, "$system/$deliveryId")
        val messages =
            facts.map { fact ->
                val tags = fact.subjects.map { Tag.of(Tags.SUBJECT, it) }.toSet() + delivery
                GenericTaggedEventMessage(GenericEventMessage(MessageType(FACT), json.writeValueAsBytes(fact.event)), tags)
            }
        val unseen = AppendCondition.withCriteria(EventCriteria.havingTags(delivery)).withMarker(ConsistencyMarker.ORIGIN)
        return try {
            commit(engine.appendEvents(unseen, null, messages).get())
            true
        } catch (e: ExecutionException) {
            if (rejected(e)) false else throw e
        } catch (e: AppendEventsTransactionRejectedException) {
            false
        }
    }

    /** Every fact about one subject, oldest first, as ledger event records. */
    fun about(subject: String): List<JsonNode> {
        val records = mutableListOf<JsonNode>()
        engine
            .source(SourcingCondition.conditionFor(EventCriteria.havingTags(Tag.of(Tags.SUBJECT, subject))))
            .reduce(Unit) { _, entry ->
                val message = entry.message()
                if (message.type().qualifiedName().toString() == FACT) {
                    val record = json.createObjectNode()
                    record.put("at", message.timestamp().toString())
                    record.set<JsonNode>("event", json.readTree(payloadOf(message)))
                    records.add(record)
                }
            }.get()
        return records
    }
}
