package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.common.configuration.Configuration
import org.axonframework.eventsourcing.eventstore.AppendCondition
import org.axonframework.eventsourcing.eventstore.AppendEventsTransactionRejectedException
import org.axonframework.eventsourcing.eventstore.ConsistencyMarker
import org.axonframework.eventsourcing.eventstore.EventStorageEngine
import org.axonframework.eventsourcing.eventstore.GenericTaggedEventMessage
import org.axonframework.eventsourcing.eventstore.GlobalIndexConsistencyMarker
import org.axonframework.eventsourcing.eventstore.SourcingCondition
import org.axonframework.messaging.core.MessageType
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.GenericEventMessage
import org.axonframework.messaging.eventstreaming.EventCriteria
import org.axonframework.messaging.eventstreaming.Tag
import org.springframework.stereotype.Component
import java.util.concurrent.ExecutionException

/** Tag keys. One place, because a mistyped key selects nothing and says nothing. */
object Tags {
    const val ENGAGEMENT = "engagement"
    const val NODE = "node"
    const val SUBJECT = "subject"
    const val DELIVERY = "delivery"
}

/** The one event that is not part of percheron's log: a node's pipeline state, latest wins. */
const val NODE_STATE = "percheron.node-state"
const val EVENT_PREFIX = "percheron.event."

data class Condition(val nodeKey: String, val after: String)

data class LedgerView(val nodes: List<JsonNode>, val events: List<JsonNode>, val position: String)

sealed interface WriteOutcome {
    data class Written(val position: String) : WriteOutcome

    data class Conflict(val position: String) : WriteOutcome
}

/**
 * percheron's ledger on a DCB event store.
 *
 * Every write is one event tagged with its engagement and, when it concerns a
 * node, that node. A conditional write is the store's own append condition:
 * "nothing tagged with this node has been appended after the position I read".
 * That is what lets a second controller, or a person ruling while a controller
 * runs, lose a race cleanly instead of overwriting.
 *
 * This talks to the storage engine directly. There are no commands, entities or
 * processors here: the ledger is a storage contract, and percheron's controller
 * is what decides.
 */
@Component
class LedgerStore(
    configuration: Configuration,
    private val json: ObjectMapper,
) {
    private val engine: EventStorageEngine = configuration.getComponent(EventStorageEngine::class.java)

    fun load(engagement: String): LedgerView {
        val events = mutableListOf<JsonNode>()
        val nodes = LinkedHashMap<String, JsonNode>()
        var marker: ConsistencyMarker = ConsistencyMarker.ORIGIN
        val stream = engine.source(SourcingCondition.conditionFor(EventCriteria.havingTags(Tag.of(Tags.ENGAGEMENT, engagement))))
        stream
            .reduce(Unit) { _, entry ->
                entry.getResource(ConsistencyMarker.RESOURCE_KEY)?.let { marker = marker.upperBound(it) }
                val message = entry.message()
                val name = message.type().qualifiedName().toString()
                if (name == NODE_STATE) {
                    val state = json.readTree(payloadOf(message))
                    nodes[state["nodeKey"].asText()] = state
                } else if (name.startsWith(EVENT_PREFIX)) {
                    val record = json.createObjectNode()
                    record.put("at", message.timestamp().toString())
                    record.set<JsonNode>("event", json.readTree(payloadOf(message)))
                    events.add(record)
                }
            }.get()
        return LedgerView(nodes.values.toList(), events, positionOf(marker))
    }

    fun append(engagement: String, event: JsonNode, condition: Condition?): WriteOutcome {
        val kind = event["kind"]?.asText() ?: throw IllegalArgumentException("the event has no `kind`")
        val tags = mutableSetOf(Tag.of(Tags.ENGAGEMENT, engagement))
        nodeOf(event)?.let { tags += Tag.of(Tags.NODE, "$engagement/$it") }
        return write(engagement, EVENT_PREFIX + kind, event, tags, condition)
    }

    fun setNodeState(engagement: String, state: JsonNode, condition: Condition?): WriteOutcome {
        val nodeKey = state["nodeKey"]?.asText() ?: throw IllegalArgumentException("the state has no `nodeKey`")
        val tags = setOf(Tag.of(Tags.ENGAGEMENT, engagement), Tag.of(Tags.NODE, "$engagement/$nodeKey"))
        return write(engagement, NODE_STATE, state, tags, condition)
    }

    private fun write(engagement: String, name: String, payload: JsonNode, tags: Set<Tag>, condition: Condition?): WriteOutcome {
        // The engagement rides in metadata as well as in a tag: a tag selects events, and only metadata comes back on a read.
        val message: EventMessage = GenericEventMessage(MessageType(name), json.writeValueAsBytes(payload), mapOf("engagement" to engagement))
        val appendCondition =
            if (condition == null) {
                AppendCondition.none()
            } else {
                AppendCondition
                    .withCriteria(EventCriteria.havingTags(Tag.of(Tags.NODE, "$engagement/${condition.nodeKey}")))
                    .withMarker(markerOf(condition.after))
            }
        return try {
            val tx = engine.appendEvents(appendCondition, null, listOf(GenericTaggedEventMessage(message, tags))).get()
            WriteOutcome.Written(positionOf(commit(tx)))
        } catch (e: ExecutionException) {
            if (rejected(e)) WriteOutcome.Conflict(load(engagement).position) else throw e
        } catch (e: AppendEventsTransactionRejectedException) {
            WriteOutcome.Conflict(load(engagement).position)
        }
    }

    /** A node event names its node in `nodeKey`; a ruling names it through the decision id `<engagement>/<node>/<key>`. */
    private fun nodeOf(event: JsonNode): String? =
        event["nodeKey"]?.asText()
            ?: event["ruling"]?.get("decision")?.get("id")?.asText()?.split("/")?.getOrNull(1)

    private fun positionOf(marker: ConsistencyMarker): String =
        if (marker == ConsistencyMarker.ORIGIN) "origin" else GlobalIndexConsistencyMarker.position(marker).toString()

    private fun markerOf(position: String): ConsistencyMarker =
        if (position == "origin" || position.isBlank()) ConsistencyMarker.ORIGIN else GlobalIndexConsistencyMarker(position.toLong())
}

@Suppress("UNCHECKED_CAST")
internal fun commit(tx: EventStorageEngine.AppendTransaction<*>): ConsistencyMarker {
    val typed = tx as EventStorageEngine.AppendTransaction<Any>
    return typed.afterCommit(typed.commit().get()).get()
}

internal fun rejected(e: Throwable): Boolean = generateSequence(e) { it.cause }.any { it is AppendEventsTransactionRejectedException }

internal fun payloadOf(message: EventMessage): ByteArray =
    when (val p = message.payload()) {
        is ByteArray -> p
        is String -> p.toByteArray()
        else -> message.payloadAs(ByteArray::class.java) ?: ByteArray(0)
    }
