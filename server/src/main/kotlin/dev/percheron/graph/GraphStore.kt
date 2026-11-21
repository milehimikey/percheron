package dev.percheron.graph

import org.neo4j.driver.AuthTokens
import org.neo4j.driver.Driver
import org.neo4j.driver.GraphDatabase
import org.neo4j.driver.Values

/**
 * The graph database, as the projection needs it: apply a batch of writes and
 * the position they bring the projection to in one transaction, say where the
 * projection stands, and empty the store for a rebuild.
 *
 * Writing the position with the data is what makes each event count once: a
 * crash between the two cannot happen, so a restart continues from exactly
 * the last event the graph holds.
 */
class GraphStore(private val driver: Driver) : AutoCloseable {
    constructor(uri: String, user: String, password: String) : this(GraphDatabase.driver(uri, if (password.isEmpty()) AuthTokens.none() else AuthTokens.basic(user, password)))

    /** A uniqueness constraint per label. `MERGE` alone does not keep keys unique, and the constraint is also the index. */
    fun prepare() {
        driver.session().use { s ->
            (Labels.all + STATE).forEach { label -> s.run("CREATE CONSTRAINT ${label.lowercase()}_key IF NOT EXISTS FOR (n:$label) REQUIRE n.key IS UNIQUE").consume() }
            s.run("CREATE INDEX run_ref IF NOT EXISTS FOR (r:Run) ON (r.ref)").consume()
            s.run("CREATE INDEX evidence_fingerprint IF NOT EXISTS FOR (v:Evidence) ON (v.fingerprint)").consume()
        }
    }

    /** The position of the last event applied, or null when nothing has been. */
    fun position(): Long? =
        driver.session().use { s ->
            s.run("MATCH (p:$STATE {key: \$key}) RETURN p.position AS position", mapOf("key" to PROJECTION)).list().firstOrNull()?.get("position")?.takeIf { !it.isNull }?.asLong()
        }

    /**
     * Applies one batch and moves the position to `position`, unless the graph
     * is already at or past it: an event the graph holds is never applied
     * twice, whoever delivers it again. Returns whether it was applied.
     */
    fun apply(writes: List<Write>, position: Long, events: Int, skipped: Int): Boolean =
        driver.session().use { s ->
            s.executeWrite { tx ->
                val at = tx.run("MATCH (p:$STATE {key: \$key}) RETURN p.position AS position", mapOf("key" to PROJECTION)).list().firstOrNull()?.get("position")?.takeIf { !it.isNull }?.asLong()
                if (at != null && at >= position) return@executeWrite false
                writes.forEach { w -> tx.run(w.cypher, Values.value(w.params)).consume() }
                tx.run(
                    "MERGE (p:$STATE {key: \$key}) SET p.position = \$position, p.updatedAt = toString(datetime()), " +
                        "p.events = coalesce(p.events, 0) + \$events, p.skipped = coalesce(p.skipped, 0) + \$skipped",
                    mapOf("key" to PROJECTION, "position" to position, "events" to events, "skipped" to skipped),
                ).consume()
                true
            }
        }

    fun status(): Map<String, Any?> =
        driver.session().use { s ->
            val state = s.run("MATCH (p:$STATE {key: \$key}) RETURN p.position AS position, p.updatedAt AS updatedAt, p.events AS events, p.skipped AS skipped", mapOf("key" to PROJECTION)).list().firstOrNull()
            val nodes = s.run("MATCH (n) WHERE NOT n:$STATE RETURN count(n) AS n").single()["n"].asLong()
            val edges = s.run("MATCH ()-[r]->() RETURN count(r) AS n").single()["n"].asLong()
            mapOf(
                "position" to state?.get("position")?.takeIf { !it.isNull }?.asLong(),
                "updatedAt" to state?.get("updatedAt")?.takeIf { !it.isNull }?.asString(),
                "events" to state?.get("events")?.takeIf { !it.isNull }?.asLong(),
                "skipped" to state?.get("skipped")?.takeIf { !it.isNull }?.asLong(),
                "nodes" to nodes,
                "edges" to edges,
            )
        }

    /** One read. The statement is one of the named questions, never a caller's text. */
    fun ask(cypher: String, params: Map<String, Any?>): List<Map<String, Any?>> =
        driver.session().use { s ->
            s.executeRead { tx -> tx.run(cypher, Values.value(params)).list { row -> row.keys().associateWith { k -> row[k].asObject() } } }
        }

    /** Empties the store, position included, in pieces small enough for a small heap. */
    fun clear() {
        driver.session().use { s ->
            do {
                val deleted = s.run("MATCH (n) WITH n LIMIT 5000 DETACH DELETE n RETURN count(*) AS n").single()["n"].asLong()
            } while (deleted > 0)
        }
    }

    /**
     * Everything the projection wrote, in a fixed order, for comparing one
     * build of the graph with another. The projection's own bookkeeping is
     * left out: when it was updated differs between two builds by design.
     */
    fun fingerprint(): List<String> =
        driver.session().use { s ->
            val nodes =
                s.run("MATCH (n) WHERE NOT n:$STATE RETURN labels(n)[0] AS label, n.key AS key, properties(n) AS props")
                    .list { "${it["label"].asString()} ${it["key"].asString()} ${line(it["props"].asMap())}" }
            val edges =
                s.run("MATCH (a)-[r]->(b) RETURN a.key AS a, type(r) AS type, b.key AS b, properties(r) AS props")
                    .list { "${it["a"].asString()} -${it["type"].asString()}-> ${it["b"].asString()} ${line(it["props"].asMap())}" }
            (nodes + edges).sorted()
        }

    private fun line(props: Map<String, Any?>): String = props.toSortedMap().entries.joinToString(";") { "${it.key}=${it.value}" }

    override fun close() = driver.close()

    companion object {
        const val STATE = "ProjectionState"
        const val PROJECTION = "work-record"
    }
}
