package dev.percheron.ledger

import com.google.protobuf.ByteString
import io.grpc.CallCredentials
import io.grpc.Context
import io.grpc.Grpc
import io.grpc.InsecureChannelCredentials
import io.grpc.ManagedChannel
import io.grpc.Metadata
import io.grpc.Status
import io.grpc.StatusRuntimeException
import io.grpc.TlsChannelCredentials
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import umadb.v1.DCBGrpc
import umadb.v1.Umadb
import java.io.File
import java.net.URI
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit

/**
 * The event store on UmaDB, over its gRPC protocol.
 *
 * `uri` is `http://host:port` for a store on a private network and
 * `https://host:port` for one behind TLS. `ca` is a PEM file to trust in
 * place of the system's certificate authorities, for a store with its own
 * certificate. The API key goes with every call as a bearer token; over
 * `http://` it crosses the network in the clear, which suits a private
 * network and nothing wider.
 *
 * The channel connects when it is first used and again after a failure, so
 * the service starts whether or not the store is up.
 */
class UmaLog(uri: String, apiKey: String, ca: String) : EventLog, AutoCloseable {
    private val channel: ManagedChannel
    private val stub: DCBGrpc.DCBBlockingStub
    private val where: String

    init {
        val target = URI(uri)
        val tls = target.scheme == "https"
        require(tls || target.scheme == "http") { "percheron.store.uri must begin http:// or https://, and `$uri` does not" }
        where = "${target.host}:${if (target.port > 0) target.port else DEFAULT_PORT}"
        require(target.host != null) { "percheron.store.uri names no host: `$uri`" }
        val credentials =
            when {
                !tls -> InsecureChannelCredentials.create()
                ca.isBlank() -> TlsChannelCredentials.create()
                else -> TlsChannelCredentials.newBuilder().trustManager(File(ca)).build()
            }
        channel =
            Grpc
                .newChannelBuilderForAddress(target.host, if (target.port > 0) target.port else DEFAULT_PORT, credentials)
                // A subscription can sit idle for hours; a ping shows a dead connection for what it is.
                .keepAliveTime(60, TimeUnit.SECONDS)
                .maxInboundMessageSize(MAX_MESSAGE_BYTES)
                .build()
        val plain = DCBGrpc.newBlockingStub(channel)
        stub = if (apiKey.isBlank()) plain else plain.withCallCredentials(BearerKey(apiKey))
    }

    override fun read(tag: String): Reading {
        val events = mutableListOf<StoredEvent>()
        var head: Long? = null
        val request = Umadb.ReadRequest.newBuilder().setQuery(tagged(tag)).build()
        asking {
            stub.withDeadlineAfter(CALL_SECONDS, TimeUnit.SECONDS).read(request).forEach { response ->
                if (response.hasHead()) head = response.head
                response.eventsList.forEach { events.add(stored(it)) }
            }
        }
        return Reading(events, head)
    }

    override fun append(events: List<NewEvent>, unless: Unless?): Long? {
        val request = Umadb.AppendRequest.newBuilder()
        events.forEach { e ->
            val event = Umadb.Event.newBuilder().setEventType(e.type).addAllTags(e.tags).setData(ByteString.copyFrom(e.data))
            e.metadata.forEach { (key, value) -> event.addMetadata(Umadb.MetadataEntry.newBuilder().setKey(key).setValue(value)) }
            request.addEvents(event)
        }
        if (unless != null) {
            val condition = Umadb.AppendCondition.newBuilder().setFailIfEventsMatch(tagged(unless.tag))
            unless.after?.let { condition.setAfter(it) }
            request.setCondition(condition)
        }
        return try {
            stub.withDeadlineAfter(CALL_SECONDS, TimeUnit.SECONDS).append(request.build()).position
        } catch (e: StatusRuntimeException) {
            // The store's answer to a condition that no longer holds.
            if (e.status.code == Status.Code.FAILED_PRECONDITION) null else throw unavailable(e)
        }
    }

    override fun head(): Long? {
        val response = asking { stub.withDeadlineAfter(CALL_SECONDS, TimeUnit.SECONDS).head(Umadb.HeadRequest.getDefaultInstance()) }
        return if (response.hasPosition()) response.position else null
    }

    override fun follow(after: Long?, batch: Int): Following {
        val request = Umadb.SubscribeRequest.newBuilder().setBatchSize(batch)
        after?.let { request.setAfter(it) }
        val context = Context.current().withCancellation()
        return object : Following {
            override fun each(onBatch: (List<StoredEvent>) -> Unit) {
                val previous = context.attach()
                try {
                    stub.subscribe(request.build()).forEach { response -> if (response.eventsCount > 0) onBatch(response.eventsList.map { stored(it) }) }
                } catch (e: StatusRuntimeException) {
                    if (!context.isCancelled) throw unavailable(e)
                } finally {
                    context.detach(previous)
                }
            }

            override fun close() {
                context.cancel(null)
            }
        }
    }

    override fun close() {
        channel.shutdownNow()
    }

    private fun <T> asking(call: () -> T): T =
        try {
            call()
        } catch (e: StatusRuntimeException) {
            throw unavailable(e)
        }

    private fun unavailable(e: StatusRuntimeException) =
        StoreUnavailable("the event store at $where did not answer: ${e.status.code}${e.status.description?.let { " ($it)" } ?: ""}", e)

    private fun tagged(tag: String): Umadb.Query = Umadb.Query.newBuilder().addItems(Umadb.QueryItem.newBuilder().addTags(tag)).build()

    private fun stored(e: Umadb.SequencedEvent): StoredEvent =
        StoredEvent(e.position, e.event.eventType, e.event.data.toByteArray(), e.event.metadataList.associate { it.key to it.value })

    /** UmaDB's API key, as it expects it: a bearer token on every call. */
    private class BearerKey(private val key: String) : CallCredentials() {
        override fun applyRequestMetadata(info: RequestInfo, executor: Executor, applier: MetadataApplier) {
            val headers = Metadata()
            headers.put(Metadata.Key.of("authorization", Metadata.ASCII_STRING_MARSHALLER), "Bearer $key")
            applier.apply(headers)
        }
    }

    companion object {
        private const val DEFAULT_PORT = 50051
        private const val CALL_SECONDS = 30L
        private const val MAX_MESSAGE_BYTES = 64 * 1024 * 1024
    }
}

@Configuration
class StoreConfiguration {
    @Bean(destroyMethod = "close")
    fun eventLog(
        @Value("\${percheron.store.uri:http://localhost:50051}") uri: String,
        @Value("\${percheron.store.api-key:}") apiKey: String,
        @Value("\${percheron.store.ca:}") ca: String,
    ): EventLog = UmaLog(uri, apiKey, ca)
}
