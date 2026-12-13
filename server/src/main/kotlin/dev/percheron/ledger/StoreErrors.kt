package dev.percheron.ledger

import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.RestControllerAdvice

/** A store that is down is the service being unavailable, said so, and not an error of the service's own. */
@RestControllerAdvice
class StoreErrors {
    @ExceptionHandler(StoreUnavailable::class)
    fun unavailable(e: StoreUnavailable): ResponseEntity<Map<String, String?>> =
        ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(mapOf("error" to e.message))
}
