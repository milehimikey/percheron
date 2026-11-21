package dev.percheron.graph

import com.fasterxml.jackson.databind.ObjectMapper
import dev.percheron.ledger.EVENT_PREFIX
import dev.percheron.ledger.FACT
import dev.percheron.ledger.NODE_STATE
import dev.percheron.ledger.Tags
import dev.percheron.ledger.payloadOf
import org.axonframework.common.configuration.Configuration
import org.axonframework.common.configuration.ConfigurationEnhancer
import org.axonframework.common.infra.ComponentDescriptor
import org.axonframework.eventsourcing.eventstore.EventStorageEngine
import org.axonframework.messaging.core.Message
import org.axonframework.messaging.core.MessageStream
import org.axonframework.messaging.core.QualifiedName
import org.axonframework.messaging.core.unitofwork.ProcessingContext
import org.axonframework.messaging.core.unitofwork.UnitOfWorkFactory
import org.axonframework.messaging.eventhandling.EventHandlingComponent
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.configuration.EventProcessorModule
import org.axonframework.messaging.eventhandling.processing.streaming.StreamingEventProcessor
import org.axonframework.messaging.eventhandling.processing.streaming.token.GlobalSequenceTrackingToken
import org.axonframework.messaging.eventhandling.processing.streaming.token.TrackingToken
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.inmemory.InMemoryTokenStore
import org.axonframework.messaging.eventhandling.replay.ResetContext
import org.axonframework.messaging.eventstreaming.EventCriteria
import org.axonframework.messaging.eventstreaming.StreamableEventSource
import org.axonframework.messaging.eventstreaming.StreamingCondition
import org.axonframework.messaging.eventstreaming.TrackingTokenSource
import org.axonframework.messaging.eventstreaming.Tag
import org.slf4j.LoggerFactory
import jakarta.annotation.PreDestroy
import org.springframework.beans.factory.annotation.Value
import org.springframework.beans.factory.ObjectProvider
import org.springframework.context.annotation.Bean
import org.springframework.stereotype.Component
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** The metadata key an event carries its engagement under. Tags select events; they do not come back on a read. */
const val ENGAGEMENT_METADATA = "engagement"

/** The event processor that keeps the graph. One processor per projection, so this one can be reset without touching another. */
const val GRAPH_PROCESSOR = "Projection_WorkRecord_Processor"

/**
 * The graph as an Axon event handling component: every event the store holds,
 * in order, translated and applied.
 *
 * It runs in a pooled-streaming event processor with one segment, because the
 * order of events across work items matters (an exit closes the run its
 * dispatch opened). It handles every event name under percheron's prefixes,
 * not a fixed list, so a kind the controller starts writing is projected
 * without a change here.
 *
 * Each event counts once. The position an event brings the graph to is
 * written in the same Neo4j transaction as the event's own writes, and an
 * event at or before the graph's position is not applied again. So the
 * processor's token does not have to be kept anywhere durable: when the
 * service starts, the processor is told to begin at the graph's own position.
 *
 * A reset empties the graph, and the processor reads from the first event
 * again. Nothing here has an effect outside the graph, so that is safe.
 */
class GraphProjection(
    private val engine: EventStorageEngine,
    private val json: ObjectMapper,
    private val uri: String,
    private val user: String,
    private val password: String,
    private val legacyEngagements: String,
) : EventHandlingComponent {
    private val log = LoggerFactory.getLogger(GraphProjection::class.java)
    private val translator = GraphTranslator()

    @Volatile private var connected: GraphStore? = null

    @Volatile private var legacy: Map<Long, String>? = null

    @Volatile var lastError: String? = null
        private set

    /** The store, connected and prepared on first use, and again after a failure closed it. */
    @Synchronized
    fun store(): GraphStore = connected ?: GraphStore(uri, user, password).also { it.prepare(); connected = it }

    fun storeIfConnected(): GraphStore? = connected

    /** Named for a reader of the configuration; `supports` is what decides. */
    override fun supportedEvents(): Set<QualifiedName> = setOf(QualifiedName(NODE_STATE), QualifiedName(FACT))

    override fun supports(name: QualifiedName): Boolean = name.toString().let { it == NODE_STATE || it == FACT || it.startsWith(EVENT_PREFIX) }

    /** One sequence: every event waits for the one before it. */
    override fun sequenceIdentifierFor(event: EventMessage, context: ProcessingContext): Any = GRAPH_PROCESSOR

    override fun handle(event: EventMessage, context: ProcessingContext): MessageStream.Empty<Message> {
        try {
            val position = TrackingToken.fromContext(context).map { it.position() }.filter { it.isPresent }.map { it.asLong }.orElse(null)
                ?: return MessageStream.empty()
            val store = store()
            val engagement = event.metadata()[ENGAGEMENT_METADATA] ?: legacyIndex()[position]
            val stored = Stored(position, event.type().qualifiedName().toString(), event.timestamp(), engagement, json.readTree(payloadOf(event)))
            val writes = translator.translate(stored)
            store.apply(writes, position, if (writes.isEmpty()) 0 else 1, if (writes.isEmpty()) 1 else 0)
            lastError = null
            return MessageStream.empty()
        } catch (e: Exception) {
            lastError = e.message ?: e.javaClass.simpleName
            // A store that failed may be a connection gone bad: the next event connects again.
            runCatching { connected?.close() }
            connected = null
            throw e
        }
    }

    override fun supportsReset(): Boolean = true

    override fun describeTo(descriptor: ComponentDescriptor) {
        descriptor.describeProperty("projection", "work record graph")
        descriptor.describeProperty("store", uri)
    }

    override fun handle(reset: ResetContext, context: ProcessingContext): MessageStream.Empty<Message> {
        log.info("graph: reset; emptying the graph to read from the first event")
        val store = store()
        store.clear()
        store.prepare()
        legacy = null
        return MessageStream.empty()
    }

    /**
     * Events written before the engagement was put in metadata name it only in
     * a tag, and a read does not return tags. For the engagements named in
     * `percheron.graph.legacy-engagements`, ask the store for the events that
     * carry each one's tag and remember the answer by position. Built once,
     * when the first event without the metadata is met, up to where the store
     * stood then: anything later carries its engagement itself.
     */
    private fun legacyIndex(): Map<Long, String> {
        legacy?.let { return it }
        synchronized(this) {
            legacy?.let { return it }
            val names = legacyEngagements.split(",").map { it.trim() }.filter { it.isNotEmpty() }
            val index = HashMap<Long, String>()
            if (names.isNotEmpty()) {
                val head = engine.latestToken().get()?.position()?.orElse(-1) ?: -1
                val start = engine.firstToken().get()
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
                            val position = TrackingToken.fromContext(entry).map { it.position() }.filter { it.isPresent }.map { it.asLong }.orElse(null) ?: continue
                            if (position > head) break
                            index[position] = name
                        }
                    } finally {
                        stream.close()
                    }
                }
                log.info("graph: {} earlier event(s) attributed to {} engagement(s) by tag", index.size, names.size)
            }
            legacy = index
            return index
        }
    }

    companion object {
        private const val IDLE_MS = 250L

        /** How many empty reads in a row mean a tag has no more earlier events. */
        private const val LEGACY_IDLE_ROUNDS = 8
    }
}

/**
 * The graph projection as the rest of the service sees it: whether there is
 * one, where it stands, a question asked of it, and a rebuild. Off unless
 * `percheron.graph.uri` is set, so the ledger works without a graph database.
 */
@Component
class GraphProjector(
    private val configuration: ObjectProvider<Configuration>,
    private val json: ObjectMapper,
    @Value("\${percheron.graph.uri:}") private val uri: String,
    @Value("\${percheron.graph.user:neo4j}") private val user: String,
    @Value("\${percheron.graph.password:}") private val password: String,
    @Value("\${percheron.graph.legacy-engagements:}") private val legacyEngagements: String,
    @Value("\${percheron.graph.batch:100}") private val batchSize: Int,
) {
    private val log = LoggerFactory.getLogger(GraphProjector::class.java)
    private val rebuilding = AtomicBoolean(false)
    private val registered = AtomicBoolean(false)

    @Volatile private var projection: GraphProjection? = null

    val enabled: Boolean get() = uri.isNotBlank()

    /** The processor is started and stopped by Axon with the application. The connection to the graph is ours to close. */
    @PreDestroy
    fun close() {
        projection?.storeIfConnected()?.close()
    }

    /**
     * Registers the processor with Axon. With no graph configured it
     * registers nothing, and the service is the ledger it was before.
     */
    @Bean
    fun graphProcessor(): ConfigurationEnhancer =
        ConfigurationEnhancer { registry ->
            // An enhancer is offered every registry, a module's own included. Registering the module
            // again inside itself would nest it without end, so it is registered once, in the first.
            if (!enabled || !registered.compareAndSet(false, true)) return@ConfigurationEnhancer
            registry.registerModule(
                EventProcessorModule
                    .pooledStreaming(GRAPH_PROCESSOR)
                    .eventHandlingComponents { components ->
                        components.declarative("work-record-graph") { cfg ->
                            GraphProjection(cfg.getComponent(EventStorageEngine::class.java), json, uri, user, password, legacyEngagements).also { projection = it }
                        }
                    }.customized { cfg, processor ->
                        processor
                            // The event store, as a source a processor can follow.
                            .eventSource(cfg.getComponent(StreamableEventSource::class.java))
                            // The application's own unit of work: the one a bare module makes cannot reach the configuration, and a reset needs to.
                            .unitOfWorkFactory(cfg.getComponent(UnitOfWorkFactory::class.java))
                            .initialSegmentCount(1)
                            .batchSize(batchSize)
                            // The graph holds its own position, so the token need not outlive the process.
                            .tokenStore(InMemoryTokenStore())
                            .initialToken { source -> startingToken().thenCompose { it?.let { t -> CompletableFuture.completedFuture(t) } ?: firstToken(source) } }
                            // Every event in the store: the projection decides by name what it handles.
                            .eventCriteria { EventCriteria.havingAnyTag() }
                    }
                    // A module declares its components when it is built. Spring's own factory builds the
                    // modules it makes; one made here has to be built here, or it is registered empty.
                    .build(),
            )
        }

    /** Where the graph stands, as a token to start after; null to start from the first event. A graph that cannot say starts from the first event, which is safe: what it holds is not applied again. */
    private fun startingToken(): CompletableFuture<TrackingToken?> =
        CompletableFuture.supplyAsync {
            val position = runCatching { projection?.store()?.position() }.onFailure { log.warn("graph: could not read the graph's position ({}); starting from the first event", it.message) }.getOrNull()
            log.info("graph: reading from {}", position ?: "the first event")
            position?.let { GlobalSequenceTrackingToken(it) }
        }

    /**
     * The store's first token, asked for until the store answers. The service
     * and the event store often start together, and a processor that gives up
     * on its first token takes the whole service down with it: the ledger
     * would be unreachable because the graph could not begin.
     */
    private fun firstToken(source: TrackingTokenSource): CompletableFuture<TrackingToken> =
        CompletableFuture.supplyAsync {
            var last: Exception? = null
            repeat(FIRST_TOKEN_TRIES) { attempt ->
                try {
                    return@supplyAsync source.firstToken(null).get(10, TimeUnit.SECONDS)
                } catch (e: Exception) {
                    last = e
                    if (attempt == 0) log.info("graph: the event store is not answering yet; waiting for it")
                    Thread.sleep(FIRST_TOKEN_WAIT_MS)
                }
            }
            throw IllegalStateException("the event store did not answer in ${FIRST_TOKEN_TRIES * FIRST_TOKEN_WAIT_MS / 1000} s", last)
        }

    /** The processor: a component of the module it was registered as, by its type and name. */
    private fun processor(): StreamingEventProcessor? {
        val root = configuration.ifAvailable ?: return null
        fun find(c: Configuration): StreamingEventProcessor? =
            c.getOptionalComponent(StreamingEventProcessor::class.java, GRAPH_PROCESSOR).orElse(null) ?: c.moduleConfigurations.firstNotNullOfOrNull { find(it) }
        return find(root)
    }

    /** Empties the graph and reads every event again: a reset of the processor, done here so an operator needs no other tool. */
    fun requestRebuild() {
        val processor = processor() ?: throw IllegalStateException("the graph's event processor is not running")
        if (!rebuilding.compareAndSet(false, true)) return
        CompletableFuture.runAsync {
            try {
                log.info("graph: rebuilding from the first event")
                processor.shutdown().get()
                // To the first event, not to the processor's usual starting point, which is where the graph stands.
                processor.resetTokens { source -> source.firstToken(null) }.get()
                processor.start().get()
            } catch (e: Exception) {
                log.error("graph: the rebuild failed: {}", e.message, e)
            } finally {
                rebuilding.set(false)
            }
        }
    }

    companion object {
        private const val FIRST_TOKEN_TRIES = 90
        private const val FIRST_TOKEN_WAIT_MS = 2_000L
    }

    /** Asks the graph a named question. Null when there is no graph to ask. */
    fun ask(question: Question, params: Map<String, Any?>): List<Map<String, Any?>>? {
        if (!enabled) return null
        return (projection ?: return null).store().ask(question.cypher, params)
    }

    fun status(): Map<String, Any?> {
        if (!enabled) return mapOf("enabled" to false, "connected" to false)
        val p = projection ?: return mapOf("enabled" to true, "connected" to false, "error" to "the event processor has not started")
        val processor = processor()
        val head = runCatching { configuration.ifAvailable?.getComponent(EventStorageEngine::class.java)?.latestToken()?.get()?.position()?.orElse(-1) }.getOrNull()
        val running = mapOf("processor" to GRAPH_PROCESSOR, "running" to (processor?.isRunning ?: false), "replaying" to (processor?.isReplaying ?: false), "rebuilding" to rebuilding.get())
        return try {
            p.store().status() + mapOf("enabled" to true, "connected" to true, "head" to head, "error" to (p.lastError ?: if (processor?.isError == true) "the event processor is in error" else null)) + running
        } catch (e: Exception) {
            mapOf("enabled" to true, "connected" to false, "error" to e.message) + running
        }
    }
}
