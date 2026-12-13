package dev.percheron.ledger

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * What the ledger asks of an event store, held to by every implementation.
 * Tags are unique to each test, so a store other tests have written to, or
 * one that already holds events, serves as well as an empty one.
 */
abstract class EventLogContract {
    abstract fun log(): EventLog

    private fun unique(name: String) = "$name:${UUID.randomUUID()}"

    private fun event(body: String, vararg tags: String, type: String = "test.event") = NewEvent(type, tags.toSet(), body.toByteArray(), mapOf("k" to body))

    @Test
    fun `reads back by tag what was appended, in order, with its type, data and metadata`() {
        val log = log()
        val a = unique("a")
        val b = unique("b")
        val first = assertNotNull(log.append(listOf(event("1", a, b)), null))
        log.append(listOf(event("2", b)), null)
        val last = assertNotNull(log.append(listOf(event("3", a, type = "test.other")), null))

        val read = log.read(a)
        assertEquals(listOf("1", "3"), read.events.map { String(it.data) })
        assertEquals(listOf("test.event", "test.other"), read.events.map { it.type })
        assertEquals(listOf(first, last), read.events.map { it.position })
        assertEquals("3", read.events.last().metadata["k"])
        assertTrue(assertNotNull(read.head) >= last)
        assertTrue(assertNotNull(log.head()) >= last)
    }

    @Test
    fun `a tag nothing carries reads as nothing`() {
        assertEquals(0, log().read(unique("none")).events.size)
    }

    @Test
    fun `an append is refused when its tag was written to after the position read`() {
        val log = log()
        val node = unique("node")
        val other = unique("node")
        val read = assertNotNull(log.append(listOf(event("1", node)), null))

        // Someone else's write to another tag does not disturb this one.
        log.append(listOf(event("x", other)), null)
        val second = assertNotNull(log.append(listOf(event("2", node)), Unless(node, read)))

        assertNull(log.append(listOf(event("late", node)), Unless(node, read)))
        assertNotNull(log.append(listOf(event("3", node)), Unless(node, second)))
        assertEquals(listOf("1", "2", "3"), log.read(node).events.map { String(it.data) })
    }

    @Test
    fun `a condition with no position refuses when the tag was ever written to, and takes all the events or none`() {
        val log = log()
        val delivery = unique("delivery")
        val one = unique("subject")
        val two = unique("subject")

        assertNotNull(log.append(listOf(event("1", one, delivery), event("2", two, delivery)), Unless(delivery, null)))
        assertNull(log.append(listOf(event("again-1", one, delivery), event("again-2", two, delivery)), Unless(delivery, null)))

        assertEquals(listOf("1"), log.read(one).events.map { String(it.data) })
        assertEquals(listOf("2"), log.read(two).events.map { String(it.data) })
    }

    @Test
    fun `following hands over what the store holds and then what is appended, until closed`() {
        val log = log()
        val tag = unique("follow")
        val start = assertNotNull(log.append(listOf(event("before", tag)), null))
        log.append(listOf(event("1", tag)), null)

        val seen = CopyOnWriteArrayList<String>()
        val following = log.follow(start, 10)
        val reader = thread { following.each { batch -> batch.forEach { seen.add(String(it.data)) } } }
        waitFor { seen.contains("1") }
        log.append(listOf(event("2", tag)), null)
        waitFor { seen.contains("2") }
        following.close()
        reader.join(5_000)

        assertTrue(!reader.isAlive, "closing ends the follow")
        assertTrue(!seen.contains("before"), "nothing at or before the starting position is handed over")
        assertTrue(seen.indexOf("1") < seen.indexOf("2"))
    }

    private fun waitFor(what: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!what() && System.currentTimeMillis() < until) Thread.sleep(20)
        assertTrue(what(), "waited 10 s")
    }
}

class MemoryLogTest : EventLogContract() {
    private val log = MemoryLog()

    override fun log(): EventLog = log
}

/**
 * The same contract against a real UmaDB. Runs when `PERCHERON_TEST_STORE_URI`
 * names one (`http://localhost:50051`), and is skipped otherwise.
 */
class UmaLogTest : EventLogContract() {
    private val uri = System.getenv("PERCHERON_TEST_STORE_URI").orEmpty()
    private val log by lazy { UmaLog(uri, System.getenv("PERCHERON_TEST_STORE_API_KEY").orEmpty(), System.getenv("PERCHERON_TEST_STORE_CA").orEmpty()) }

    override fun log(): EventLog {
        assumeTrue(uri.isNotBlank(), "PERCHERON_TEST_STORE_URI is not set")
        return log
    }
}
