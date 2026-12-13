package dev.percheron.ledger

/** An event to append. Tags select it later; metadata comes back with it on a read. */
class NewEvent(val type: String, val tags: Set<String>, val data: ByteArray, val metadata: Map<String, String> = emptyMap())

/** An event as the store holds it. Positions start at 1 and have no gaps. */
class StoredEvent(val position: Long, val type: String, val data: ByteArray, val metadata: Map<String, String>)

/** What a read returned, and the position of the store's last event when it was made: null for an empty store. */
class Reading(val events: List<StoredEvent>, val head: Long?)

/** An append condition: refuse the append when any event tagged `tag` sits after `after`. A null `after` means anywhere. */
data class Unless(val tag: String, val after: Long?)

/**
 * The store could not be asked, or did not answer: down, unreachable, or
 * refusing the service's key. An append that ended this way may or may not
 * have been written; a conditional one is safe to send again, because the
 * store refuses it if the first copy landed.
 */
class StoreUnavailable(message: String, cause: Throwable) : RuntimeException(message, cause)

/** A subscription to every event after a position. */
interface Following : AutoCloseable {
    /**
     * Hands over each batch in order, first what the store already holds and
     * then what is appended, and blocks while it waits for more. Returns once
     * closed; throws [StoreUnavailable] when the store fails.
     */
    fun each(onBatch: (List<StoredEvent>) -> Unit)
}

/**
 * The event store as the ledger needs it: events with tags, read by tag, and
 * an append the store itself refuses when its condition no longer holds
 * (a dynamic consistency boundary).
 *
 * This is the whole of what the service asks of a store, so a different one
 * is a different implementation of these four functions. Each throws
 * [StoreUnavailable] when the store cannot be reached.
 */
interface EventLog {
    /** Every event carrying `tag`, oldest first. */
    fun read(tag: String): Reading

    /** Appends all the events or none. Returns the position of the last one, or null when the condition refused them. */
    fun append(events: List<NewEvent>, unless: Unless?): Long?

    /** The position of the last event, or null for an empty store. */
    fun head(): Long?

    /** Every event after `after`, whatever its tags; from the first event when `after` is null. */
    fun follow(after: Long?, batch: Int): Following
}

/** The metadata key an event carries its engagement under. Tags select events; they do not come back on a read. */
const val ENGAGEMENT_METADATA = "engagement"

/** The metadata key for when an event was written. The store keeps no time of its own. */
const val AT_METADATA = "at"
