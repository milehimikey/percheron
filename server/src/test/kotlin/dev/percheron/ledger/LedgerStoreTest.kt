package dev.percheron.ledger

import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

/** The ledger's own rules, on a store in memory: what a load folds, what a condition guards, what a delivery may do twice. */
class LedgerStoreTest {
    private val json = ObjectMapper()
    private val log = MemoryLog()
    private val ledger = LedgerStore(log, json)
    private val facts = FactStore(log, json)

    private fun tree(body: String) = json.readTree(body)

    private fun written(outcome: WriteOutcome) = assertIs<WriteOutcome.Written>(outcome).position

    @Test
    fun `an engagement nothing was written to loads empty`() {
        val view = ledger.load("none")
        assertEquals(0, view.events.size)
        assertEquals(0, view.nodes.size)
        assertEquals("origin", view.position)
    }

    @Test
    fun `a load returns the engagement's events in order and each node's latest state, and no other engagement's`() {
        ledger.append("eng", tree("""{"kind":"claimed","nodeKey":"a","by":"c1"}"""), null)
        ledger.setNodeState("eng", tree("""{"nodeKey":"a","round":0}"""), null)
        ledger.setNodeState("eng", tree("""{"nodeKey":"b","round":0}"""), null)
        ledger.append("other", tree("""{"kind":"claimed","nodeKey":"a","by":"c9"}"""), null)
        val last = written(ledger.setNodeState("eng", tree("""{"nodeKey":"a","round":1}"""), null))

        val view = ledger.load("eng")
        assertEquals(listOf("c1"), view.events.map { it["event"]["by"].asText() })
        assertEquals(mapOf("a" to 1, "b" to 0), view.nodes.associate { it["nodeKey"].asText() to it["round"].asInt() })
        assertEquals(last, view.position)
        assertTrue(Instant.parse(view.events.single()["at"].asText()).isAfter(Instant.parse("2026-01-01T00:00:00Z")))
    }

    @Test
    fun `an event comes back as it was written, whatever its kind and fields`() {
        // The store reads `kind`, `nodeKey` and a ruling's decision id, and nothing else: what percheron adds to an event needs no change here.
        val written =
            listOf(
                """{"kind":"check","nodeKey":"a","stepId":"probe","pass":true,"detail":"ok","ms":41000,"measures":{"mutants":38,"strength":85.3,"tiny":1.0E-7,"big":12345678901234,"neg":-2.5}}""",
                """{"kind":"found","nodeKey":"a","stepId":"review","findings":[{"severity":"major","class":"security","at":"src/A.kt:12","against":"slice.md:40","line":3},{"severity":"model-gap","against":"rule 4","line":9}],"resolved":1,"noteConflicts":0,"dropped":["line 5: no class"],"source":{"ref":"review/findings.md","sha256":"abab"}}""",
                """{"kind":"found","nodeKey":"a","stepId":"critique","findings":[]}""",
                """{"kind":"decided","nodeKey":"a","stepId":"implement","decisions":[{"ref":{"kind":"decision","id":"eng/a/order","version":"1"},"wrongIf":"the spec says “otherwise”","basis":[{"cite":"docs/x.md:3","pin":{"line":3,"sha256":"cdcd"}}]}],"dropped":[],"withdrawn":["old"],"unpinned":["order: docs/gone.md:99"]}""",
                """{"kind":"a-kind-not-yet-invented","nodeKey":"a","anything":{"nested":[1,null,true]}}""",
            )
        written.forEach { written(ledger.append("eng", tree(it), null)) }

        assertEquals(written.map(::tree), ledger.load("eng").events.map { it["event"] })
    }

    @Test
    fun `a conditional write loses to an earlier write on its node and is told where the ledger stands`() {
        val read = ledger.load("eng").position
        written(ledger.append("eng", tree("""{"kind":"claimed","nodeKey":"a","by":"c1"}"""), Condition("a", read)))

        val lost = assertIs<WriteOutcome.Conflict>(ledger.append("eng", tree("""{"kind":"claimed","nodeKey":"a","by":"c2"}"""), Condition("a", read)))
        assertEquals(ledger.load("eng").position, lost.position)
        // Another node, and the same node in another engagement, are not what the condition guards.
        written(ledger.append("eng", tree("""{"kind":"claimed","nodeKey":"b","by":"c2"}"""), Condition("b", read)))
        written(ledger.append("other", tree("""{"kind":"claimed","nodeKey":"a","by":"c2"}"""), Condition("a", read)))
        written(ledger.setNodeState("eng", tree("""{"nodeKey":"a","round":1}"""), Condition("a", lost.position)))

        assertEquals(listOf("c1", "c2"), ledger.load("eng").events.map { it["event"]["by"].asText() })
    }

    @Test
    fun `a ruling is a write to the node its decision belongs to`() {
        val read = ledger.load("eng").position
        written(ledger.append("eng", tree("""{"kind":"ruled","ruling":{"decision":{"kind":"decision","id":"eng/a/check-order"}}}"""), null))

        assertIs<WriteOutcome.Conflict>(ledger.setNodeState("eng", tree("""{"nodeKey":"a","round":1}"""), Condition("a", read)))
    }

    @Test
    fun `an event with no kind, a state with no node and a position the ledger never gave out are refused`() {
        assertThrows<IllegalArgumentException> { ledger.append("eng", tree("""{"nodeKey":"a"}"""), null) }
        assertThrows<IllegalArgumentException> { ledger.setNodeState("eng", tree("""{"round":1}"""), null) }
        assertThrows<IllegalArgumentException> { ledger.append("eng", tree("""{"kind":"claimed","nodeKey":"a"}"""), Condition("a", "yesterday")) }
    }

    @Test
    fun `a delivery's facts are recorded once, found by each subject, and not part of any engagement`() {
        val merged = TranslatedFact(listOf("pr:7", "branch:b/a"), tree("""{"kind":"fact-observed","fact":"merged"}"""))
        val closed = TranslatedFact(listOf("pr:7"), tree("""{"kind":"fact-observed","fact":"closed"}"""))

        assertTrue(facts.record("github", "d1", listOf(merged, closed)))
        assertTrue(!facts.record("github", "d1", listOf(merged, closed)), "a redelivery is refused")
        assertTrue(facts.record("github", "d2", emptyList()))

        assertEquals(listOf("merged", "closed"), facts.about("pr:7").map { it["event"]["fact"].asText() })
        assertEquals(listOf("merged"), facts.about("branch:b/a").map { it["event"]["fact"].asText() })
        assertEquals(0, ledger.load("github").events.size)
    }
}
