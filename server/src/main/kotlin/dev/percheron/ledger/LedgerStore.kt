package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.stereotype.Component
import java.time.Instant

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
 * This talks to the event store directly. There are no commands, entities or
 * processors here: the ledger is a storage contract, and percheron's controller
 * is what decides.
 */
@Component
class LedgerStore(
    private val log: EventLog,
    private val json: ObjectMapper,
) {
    fun load(engagement: String): LedgerView {
        val events = mutableListOf<JsonNode>()
        val nodes = LinkedHashMap<String, JsonNode>()
        val reading = log.read(tagOf(Tags.ENGAGEMENT, engagement))
        for (stored in reading.events) {
            if (stored.type == NODE_STATE) {
                val state = json.readTree(stored.data)
                nodes[state["nodeKey"].asText()] = state
            } else if (stored.type.startsWith(EVENT_PREFIX)) {
                events.add(recordOf(json, stored))
            }
        }
        // Where the whole store stood, not only this engagement: a condition holds from there just the same.
        return LedgerView(nodes.values.toList(), events, positionOf(reading.head ?: reading.events.lastOrNull()?.position))
    }

    fun append(engagement: String, event: JsonNode, condition: Condition?): WriteOutcome {
        val kind = event["kind"]?.asText() ?: throw IllegalArgumentException("the event has no `kind`")
        val tags = mutableSetOf(tagOf(Tags.ENGAGEMENT, engagement))
        nodeOf(event)?.let { tags += tagOf(Tags.NODE, "$engagement/$it") }
        return write(engagement, EVENT_PREFIX + kind, event, tags, condition)
    }

    fun setNodeState(engagement: String, state: JsonNode, condition: Condition?): WriteOutcome {
        val nodeKey = state["nodeKey"]?.asText() ?: throw IllegalArgumentException("the state has no `nodeKey`")
        val tags = setOf(tagOf(Tags.ENGAGEMENT, engagement), tagOf(Tags.NODE, "$engagement/$nodeKey"))
        return write(engagement, NODE_STATE, state, tags, condition)
    }

    private fun write(engagement: String, name: String, payload: JsonNode, tags: Set<String>, condition: Condition?): WriteOutcome {
        // The engagement rides in metadata as well as in a tag: a tag selects events, and the projection reads every event whatever its tags.
        val event = NewEvent(name, tags, json.writeValueAsBytes(payload), mapOf(ENGAGEMENT_METADATA to engagement, AT_METADATA to Instant.now().toString()))
        val unless = condition?.let { Unless(tagOf(Tags.NODE, "$engagement/${it.nodeKey}"), afterOf(it.after)) }
        val position = log.append(listOf(event), unless) ?: return WriteOutcome.Conflict(load(engagement).position)
        return WriteOutcome.Written(positionOf(position))
    }

    /** A node event names its node in `nodeKey`; a ruling names it through the decision id `<engagement>/<node>/<key>`. */
    private fun nodeOf(event: JsonNode): String? =
        event["nodeKey"]?.asText()
            ?: event["ruling"]?.get("decision")?.get("id")?.asText()?.split("/")?.getOrNull(1)

    private fun positionOf(position: Long?): String = position?.toString() ?: "origin"

    private fun afterOf(position: String): Long? =
        if (position == "origin" || position.isBlank()) {
            null
        } else {
            position.toLongOrNull() ?: throw IllegalArgumentException("`$position` is not a position this ledger gave out")
        }
}

/** A tag as the store holds it: one string, the key before the first colon. */
internal fun tagOf(key: String, value: String): String = "$key:$value"

/** A stored event as a ledger record: when it was written, and the event. */
internal fun recordOf(json: ObjectMapper, stored: StoredEvent): JsonNode {
    val record = json.createObjectNode()
    record.put("at", stored.metadata[AT_METADATA] ?: "")
    record.set<JsonNode>("event", json.readTree(stored.data))
    return record
}
