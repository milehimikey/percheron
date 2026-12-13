package dev.percheron.graph

import com.fasterxml.jackson.databind.ObjectMapper
import dev.percheron.ledger.AT_METADATA
import dev.percheron.ledger.ENGAGEMENT_METADATA
import dev.percheron.ledger.EVENT_PREFIX
import dev.percheron.ledger.EventLog
import dev.percheron.ledger.FACT
import dev.percheron.ledger.Following
import dev.percheron.ledger.NODE_STATE
import dev.percheron.ledger.StoreUnavailable
import dev.percheron.ledger.StoredEvent
import jakarta.annotation.PostConstruct
import jakarta.annotation.PreDestroy
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Value
import org.springframework.stereotype.Component
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean

/** The name the projection reports itself under. One name per projection, so a second one can be told apart. */
const val GRAPH_PROCESSOR = "Projection_WorkRecord_Processor"

/**
 * The graph projection: every event the store holds, in order, translated
 * and applied to Neo4j. Off unless `percheron.graph.uri` is set, so the
 * ledger works without a graph database.
 *
 * One thread follows the store, because the order of events across work
 * items matters (an exit closes the run its dispatch opened). It takes every
 * event under percheron's names, not a fixed list, so a kind the controller
 * starts writing is projected without a change here.
 *
 * Each event counts once. The position a batch brings the graph to is written
 * in the same Neo4j transaction as the batch's own writes, and a batch at or
 * before the graph's position is not applied again. So the graph is its own
 * bookmark: when the service starts, or after any failure, the thread asks
 * the graph where it stands and follows the store from there.
 *
 * A rebuild empties the graph and reads from the first event again. Nothing
 * here has an effect outside the graph, so that is safe.
 */
@Component
class GraphProjector(
    private val events: EventLog,
    private val json: ObjectMapper,
    @Value("\${percheron.graph.uri:}") private val uri: String,
    @Value("\${percheron.graph.user:neo4j}") private val user: String,
    @Value("\${percheron.graph.password:}") private val password: String,
    @Value("\${percheron.graph.batch:100}") private val batchSize: Int,
) {
    private val log = LoggerFactory.getLogger(GraphProjector::class.java)
    private val translator = GraphTranslator()
    private val stopping = AtomicBoolean(false)
    private val rebuild = AtomicBoolean(false)

    @Volatile private var connected: GraphStore? = null

    @Volatile private var following: Following? = null

    @Volatile private var thread: Thread? = null

    /** While reading again after a rebuild: the position that ends it. */
    @Volatile private var replayUntil: Long? = null

    @Volatile private var lastError: String? = null

    /** Whether the last failure was the event store's and not the graph's: that one is over as soon as the store answers. */
    @Volatile private var storeFailed = false

    val enabled: Boolean get() = uri.isNotBlank()

    /** The store, connected and prepared on first use, and again after a failure closed it. */
    @Synchronized
    private fun store(): GraphStore = connected ?: GraphStore(uri, user, password).also { it.prepare(); connected = it }

    @PostConstruct
    fun start() {
        if (!enabled) return
        thread = Thread(::run, "graph-projection").also { it.isDaemon = true; it.start() }
    }

    @PreDestroy
    fun close() {
        stopping.set(true)
        following?.close()
        thread?.let { it.interrupt(); it.join(STOP_WAIT_MS) }
        connected?.close()
    }

    /**
     * Follows the store until the service stops. Any failure, of the store
     * or of the graph, ends one round: the next begins from the graph's own
     * position, so nothing is lost and nothing is applied twice. The ledger
     * is never held up by it.
     */
    private fun run() {
        var quiet = false
        while (!stopping.get()) {
            try {
                if (rebuild.get()) {
                    log.info("graph: rebuilding; emptying the graph to read from the first event")
                    val store = store()
                    store.clear()
                    store.prepare()
                    replayUntil = events.head()
                    rebuild.set(false)
                    // Whatever was wrong was wrong with the graph that is now gone.
                    lastError = null
                }
                val after = store().position()
                // Asked before following, which says nothing until there is an event: a store that is down fails here.
                val head = events.head() ?: 0
                // A graph past the end of the store was built from another store. It would take none of this one's
                // events until they passed its position, and say nothing: so it stops here and says why.
                check(after == null || after <= head) {
                    "the graph is at event $after and the event store ends at $head: the graph was built from a different store. Rebuild it (POST /v1/graph/rebuild)"
                }
                if (storeFailed) {
                    storeFailed = false
                    lastError = null
                    log.info("graph: the event store is answering again; reading from {}", after?.let { "after event $it" } ?: "the first event")
                }
                if (!quiet) log.info("graph: reading from {}", after?.let { "after event $it" } ?: "the first event")
                val round = events.follow(after, batchSize)
                following = round
                // Asked again after `following` is set: a rebuild or a stop either saw this round and closed it, or is seen here.
                if (stopping.get() || rebuild.get()) round.close()
                round.use { it.each { batch -> apply(batch); if (rebuild.get()) round.close() } }
                quiet = false
            } catch (e: InterruptedException) {
                return
            } catch (e: Exception) {
                if (stopping.get()) return
                val message = e.message ?: e.javaClass.simpleName
                if (!quiet || message != lastError) log.warn("graph: {}; trying again every {} s", message, RETRY_MS / 1000)
                quiet = true
                lastError = message
                storeFailed = e is StoreUnavailable
                // A store that failed may be a connection gone bad: the next round connects again.
                runCatching { connected?.close() }
                connected = null
                try {
                    Thread.sleep(RETRY_MS)
                } catch (interrupted: InterruptedException) {
                    return
                }
            } finally {
                following = null
            }
        }
    }

    private fun apply(batch: List<StoredEvent>) {
        val writes = mutableListOf<Write>()
        var applied = 0
        var skipped = 0
        for (event in batch) {
            if (!(event.type == NODE_STATE || event.type == FACT || event.type.startsWith(EVENT_PREFIX))) continue
            val at = event.metadata[AT_METADATA]?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: Instant.EPOCH
            val translated = translator.translate(Stored(event.position, event.type, at, event.metadata[ENGAGEMENT_METADATA], json.readTree(event.data)))
            if (translated.isEmpty()) skipped++ else applied++
            writes += translated
        }
        val position = batch.last().position
        store().apply(writes, position, applied, skipped)
        lastError = null
        replayUntil?.let { if (position >= it) replayUntil = null }
    }

    /** Empties the graph and reads every event again. Done here so an operator needs no other tool. */
    fun requestRebuild() {
        check(thread?.isAlive == true) { "the graph projection is not running" }
        rebuild.set(true)
        following?.close()
    }

    /** Asks the graph a named question. Null when there is no graph to ask. */
    fun ask(question: Question, params: Map<String, Any?>): List<Map<String, Any?>>? {
        if (!enabled) return null
        return store().ask(question.cypher, params)
    }

    fun status(): Map<String, Any?> {
        if (!enabled) return mapOf("enabled" to false, "connected" to false)
        val head = runCatching { events.head() ?: 0 }.getOrNull()
        val running =
            mapOf(
                "processor" to GRAPH_PROCESSOR,
                // Following the store, not merely alive: a projection that is waiting to try again is not running.
                "running" to (following != null),
                "replaying" to (replayUntil != null),
                "rebuilding" to rebuild.get(),
            )
        return try {
            store().status() + mapOf("enabled" to true, "connected" to true, "head" to head, "error" to lastError) + running
        } catch (e: Exception) {
            mapOf("enabled" to true, "connected" to false, "error" to e.message) + running
        }
    }

    companion object {
        private const val RETRY_MS = 5_000L
        private const val STOP_WAIT_MS = 5_000L
    }
}
