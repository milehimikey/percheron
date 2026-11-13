package dev.percheron.ledger

import com.fasterxml.jackson.databind.JsonNode
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

data class AppendRequest(val event: JsonNode, val condition: Condition? = null)

data class StateRequest(val state: JsonNode, val condition: Condition? = null)

data class WriteResponse(val ok: Boolean, val position: String, val conflict: Boolean? = null)

/**
 * percheron's `Ledger` contract over HTTP: load, append, set a node's state.
 * A refused conditional write is 409 with the position to read again from. It
 * is a result, not an error.
 */
@RestController
@RequestMapping("/v1/engagements/{engagement}")
class LedgerController(private val store: LedgerStore) {
    @GetMapping
    fun load(@PathVariable engagement: String): LedgerView = store.load(engagement)

    @PostMapping("/events")
    fun append(@PathVariable engagement: String, @RequestBody body: AppendRequest): ResponseEntity<WriteResponse> =
        respond(store.append(engagement, body.event, body.condition))

    @PutMapping("/nodes/{nodeKey}")
    fun setNodeState(@PathVariable engagement: String, @PathVariable nodeKey: String, @RequestBody body: StateRequest): ResponseEntity<WriteResponse> {
        require(body.state["nodeKey"]?.asText() == nodeKey) { "the state's nodeKey does not match the path" }
        return respond(store.setNodeState(engagement, body.state, body.condition))
    }

    private fun respond(outcome: WriteOutcome): ResponseEntity<WriteResponse> =
        when (outcome) {
            is WriteOutcome.Written -> ResponseEntity.ok(WriteResponse(ok = true, position = outcome.position))
            is WriteOutcome.Conflict -> ResponseEntity.status(HttpStatus.CONFLICT).body(WriteResponse(ok = false, position = outcome.position, conflict = true))
        }

    @ExceptionHandler(IllegalArgumentException::class)
    fun badRequest(e: IllegalArgumentException): ResponseEntity<Map<String, String?>> = ResponseEntity.badRequest().body(mapOf("error" to e.message))
}
