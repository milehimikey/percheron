package dev.percheron.ledger

import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** The event store's contract in memory, for tests that are about the ledger and not about a store. */
class MemoryLog : EventLog {
    private class Held(val event: StoredEvent, val tags: Set<String>)

    private val lock = ReentrantLock()
    private val more = lock.newCondition()
    private val held = mutableListOf<Held>()

    override fun read(tag: String): Reading =
        lock.withLock { Reading(held.filter { tag in it.tags }.map { it.event }, held.lastOrNull()?.event?.position) }

    override fun append(events: List<NewEvent>, unless: Unless?): Long? =
        lock.withLock {
            if (unless != null && held.any { unless.tag in it.tags && it.event.position > (unless.after ?: 0) }) return null
            events.forEach { held.add(Held(StoredEvent(held.size + 1L, it.type, it.data, it.metadata), it.tags)) }
            more.signalAll()
            held.last().event.position
        }

    override fun head(): Long? = lock.withLock { held.lastOrNull()?.event?.position }

    override fun follow(after: Long?, batch: Int): Following =
        object : Following {
            @Volatile private var closed = false

            override fun each(onBatch: (List<StoredEvent>) -> Unit) {
                var at = (after ?: 0).toInt()
                while (!closed) {
                    val next =
                        lock.withLock {
                            while (!closed && held.size <= at) more.await()
                            held.drop(at).take(batch).map { it.event }
                        }
                    if (next.isEmpty()) continue
                    at += next.size
                    onBatch(next)
                }
            }

            override fun close() {
                closed = true
                lock.withLock { more.signalAll() }
            }
        }
}
