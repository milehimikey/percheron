package dev.percheron.graph

import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

/** Where the graph projection stands, and the one thing an operator may do to it: build it again. */
@RestController
@RequestMapping("/v1/graph")
class GraphController(private val projector: GraphProjector) {
    @GetMapping
    fun status(): Map<String, Any?> = projector.status()

    @PostMapping("/rebuild")
    fun rebuild(): ResponseEntity<Map<String, Any?>> {
        if (!projector.enabled) return ResponseEntity.status(409).body(mapOf("error" to "no graph database is configured (percheron.graph.uri)"))
        projector.requestRebuild()
        return ResponseEntity.accepted().body(mapOf("rebuilding" to true))
    }
}
