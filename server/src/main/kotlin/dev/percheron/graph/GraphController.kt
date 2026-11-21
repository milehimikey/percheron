package dev.percheron.graph

import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController

/** Where the graph projection stands, and the one thing an operator may do to it: build it again. */
@RestController
@RequestMapping("/v1/graph")
class GraphController(private val projector: GraphProjector) {
    @GetMapping
    fun status(): Map<String, Any?> = projector.status()

    /** The questions the graph can be asked by name. */
    @GetMapping("/ask")
    fun questions(): Map<String, Any?> = mapOf("questions" to GraphQuestions.all.map { mapOf("name" to it.name, "about" to it.about, "needs" to it.needs) })

    /**
     * One named question about one engagement. Other query parameters are the
     * values the question needs (`node`, `class`). The answer says how far the
     * projection has read, so a caller can tell a current answer from a stale one.
     */
    @GetMapping("/ask/{name}")
    fun ask(@PathVariable name: String, @RequestParam engagement: String, @RequestParam params: Map<String, String>): ResponseEntity<Map<String, Any?>> {
        val question = GraphQuestions.named(name) ?: return ResponseEntity.status(404).body(mapOf("error" to "no question named \"$name\"", "questions" to GraphQuestions.all.map { it.name }))
        val missing = question.needs.filter { params[it].isNullOrBlank() }
        if (missing.isNotEmpty()) return ResponseEntity.badRequest().body(mapOf("error" to "\"$name\" needs: ${missing.joinToString(", ")}"))
        val values = mapOf("engagement" to engagement) + question.needs.associateWith { params[it] }
        val rows = projector.ask(question, values) ?: return ResponseEntity.status(409).body(mapOf("error" to "no graph database is configured or connected"))
        val status = projector.status()
        return ResponseEntity.ok(mapOf("question" to name, "about" to question.about, "rows" to rows, "position" to status["position"], "head" to status["head"]))
    }

    @PostMapping("/rebuild")
    fun rebuild(): ResponseEntity<Map<String, Any?>> {
        if (!projector.enabled) return ResponseEntity.status(409).body(mapOf("error" to "no graph database is configured (percheron.graph.uri)"))
        projector.requestRebuild()
        return ResponseEntity.accepted().body(mapOf("rebuilding" to true))
    }
}
