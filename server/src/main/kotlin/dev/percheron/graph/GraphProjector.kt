package dev.percheron.graph

import com.fasterxml.jackson.databind.ObjectMapper
import dev.percheron.ledger.Tags
import dev.percheron.ledger.payloadOf
import org.axonframework.common.configuration.Configuration
import org.axonframework.eventsourcing.eventstore.EventStorageEngine
import org.axonframework.messaging.eventhandling.processing.streaming.token.GlobalSequenceTrackingToken
import org.axonframework.messaging.eventhandling.processing.streaming.token.TrackingToken
import org.axonframework.messaging.eventstreaming.EventCriteria
import org.axonframework.messaging.eventstreaming.StreamingCondition
import org.axonframework.messaging.eventstreaming.Tag
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.SmartLifecycle
import org.springframework.stereotype.Component
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** The metadata key an event carries its engagement under. Tags select events; they do not come back on a read. */
const val ENGAGEMENT_METADATA = "engagement"

/**
 * Keeps the graph up to date with the event store: reads every event after
 * the position the graph holds, in order, and applies it.
 *
 * It is a reader of the storage engine like the rest of this service, not an
 * Axon event processor, for one reason: the position is written to the graph
 * in the same transaction as the data, which a token store elsewhere cannot
 * do. One instance runs. Off unless `percheron.graph.uri` is set, so the
 * ledger works without a graph database.
 *
 * A rebuild empties the graph and reads from the first event again. Nothing
 * here has an effect outside the graph, so reading everything twice is safe.
 */
@Component
class GraphProjector(
    configuration: Configuration,
    private val json: ObjectMapper,
    @Value("\${percheron.graph.uri:}") private val uri: String,
    @Value("\${percheron.graph.user:neo4j}") private val user: String,
    @Value("\${percheron.graph.password:}") private val password: String,
    @Value("\${percheron.graph.legacy-engagements:}") private val legacyEngagements: String,
    @Value("\${percheron.graph.batch:200}") private val batchSize: Int,
) : SmartLifecycle {
    private val log = LoggerFactory.getLogger(GraphProjector::class.java)
    private val engine: EventStorageEngine = configuration.getComponent(EventStorageEngine::class.java)
    private val translator = GraphTranslator()
    private val running = AtomicBoolean(false)
    private val rebuild = AtomicBoolean(false)
    private val seen = AtomicLong(-1)

    @Volatile private var store: GraphStore? = null

    @Volatile private var thread: Thread? = null

    @Volatile private var lastError: String? = null

    val enabled: Boolean get() = uri.isNotBlank()

    override fun start() {
        if (!enabled || !running.compareAndSet(false, true)) return
        thread = Thread(::run, "percheron-graph").apply { isDaemon = true; start() }
    }

    override fun stop() {
        running.set(false)
        thread?.interrupt()
        thread?.join(5_000)
        store?.close()
        store = null
    }

    override fun isRunning(): Boolean = running.get()

    /** Asks the running projector to empty the graph and read from the first event again. */
    fun requestRebuild() {
        rebuild.set(true)
        thread?.interrupt()
    }

    /** Asks the graph a named question. Null when there is no graph to ask. */
    fun ask(question: Question, params: Map<String, Any?>): List<Map<String, Any?>>? = store?.ask(question.cypher, params)

    fun status(): Map<String, Any?> {
        val s = store ?: return mapOf("enabled" to enabled, "connected" to false, "error" to lastError)
        val head = runCatching { engine.latestToken().get().position().orElse(-1) }.getOrNull()
        return try {
            s.status() + mapOf("enabled" to true, "connected" to true, "head" to head, "error" to lastError)
        } catch (e: Exception) {
            mapOf("enabled" to true, "connected" to false, "error" to e.message)
        }
    }

    private fun run() {
        var backoff = 1_000L
        while (running.get()) {
            try {
                val s = store ?: GraphStore(uri, user, password).also { it.prepare(); store = it }
                if (rebuild.compareAndSet(true, false)) {
                    log.info("graph: rebuilding from the first event")
                    s.clear()
                    s.prepare()
                }
                follow(s)
                backoff = 1_000L
            } catch (e: InterruptedException) {
                // A rebuild or a stop: the loop condition and the rebuild flag say which.
            } catch (e: Exception) {
                lastError = e.message ?: e.javaClass.simpleName
                log.warn("graph: stopped reading ({}); trying again in {} ms", lastError, backoff)
                try {
                    Thread.sleep(backoff)
                } catch (_: InterruptedException) {
                }
                backoff = (backoff * 2).coerceAtMost(30_000L)
            }
        }
    }

    /** Reads from the graph's position until told to stop, a rebuild is asked for, or the stream fails. */
    private fun follow(s: GraphStore) {
        val from = s.position()
        val legacy = legacyIndex(from)
        val start: TrackingToken = if (from == null) engine.firstToken().get() else GlobalSequenceTrackingToken(from)
        val stream = engine.stream(StreamingCondition.startingFrom(start))
        log.info("graph: reading from {}", from ?: "the first event")
        try {
            val writes = mutableListOf<Write>()
            var events = 0
            var skipped = 0
            var last = from ?: -1L
            var idleSince = System.nanoTime()
            fun flush() {
                if (events == 0 && skipped == 0) return
                s.apply(writes, last, events, skipped)
                seen.set(last)
                lastError = null
                writes.clear(); events = 0; skipped = 0
            }
            while (running.get() && !rebuild.get()) {
                stream.error().ifPresent { throw it }
                val entry = stream.next().orElse(null)
                if (entry == null) {
                    flush()
                    if (stream.isCompleted) return
                    Thread.sleep(IDLE_MS)
                    continue
                }
                val position = positionOf(entry) ?: continue
                // A stream may hand back the event the position names; it has been applied.
                if (position <= last) continue
                val message = entry.message()
                val name = message.type().qualifiedName().toString()
                val engagement = message.metadata()[ENGAGEMENT_METADATA] ?: legacy[position]
                val stored = Stored(position, name, message.timestamp(), engagement, json.readTree(payloadOf(message)))
                val translated = translator.translate(stored)
                if (translated.isEmpty()) skipped++ else { writes += translated; events++ }
                last = position
                if (events + skipped >= batchSize || System.nanoTime() - idleSince > FLUSH_NS) {
                    flush()
                    idleSince = System.nanoTime()
                }
            }
            flush()
        } finally {
            stream.close()
        }
    }

    /**
     * Events written before the engagement was put in metadata name it only in
     * a tag, and a read does not return tags. For the engagements named in
     * `percheron.graph.legacy-engagements`, ask the store for the events that
     * carry each one's tag and remember the answer by position. The stream is
     * read up to where the store stood when this began; anything later carries
     * its engagement itself.
     */
    private fun legacyIndex(from: Long?): Map<Long, String> {
        val names = legacyEngagements.split(",").map { it.trim() }.filter { it.isNotEmpty() }
        if (names.isEmpty()) return emptyMap()
        val head = engine.latestToken().get()?.position()?.orElse(-1) ?: -1
        val start: TrackingToken = if (from == null) engine.firstToken().get() else GlobalSequenceTrackingToken(from)
        val index = HashMap<Long, String>()
        for (name in names) {
            val stream = engine.stream(StreamingCondition.conditionFor(start, EventCriteria.havingTags(Tag.of(Tags.ENGAGEMENT, name))))
            try {
                var idle = 0
                while (idle < LEGACY_IDLE_ROUNDS) {
                    stream.error().ifPresent { throw it }
                    val entry = stream.next().orElse(null)
                    if (entry == null) {
                        if (stream.isCompleted) break
                        idle++
                        Thread.sleep(IDLE_MS)
                        continue
                    }
                    idle = 0
                    val position = positionOf(entry) ?: continue
                    if (position > head) break
                    index[position] = name
                }
            } finally {
                stream.close()
            }
        }
        log.info("graph: {} earlier event(s) attributed to {} engagement(s) by tag", index.size, names.size)
        return index
    }

    private fun positionOf(entry: org.axonframework.messaging.core.MessageStream.Entry<*>): Long? =
        TrackingToken.fromContext(entry).map { it.position() }.filter { it.isPresent }.map { it.asLong }.orElse(null)

    companion object {
        private const val IDLE_MS = 250L
        private const val FLUSH_NS = 1_000_000_000L

        /** How many empty reads in a row mean a tag has no more earlier events. */
        private const val LEGACY_IDLE_ROUNDS = 8
    }
}
