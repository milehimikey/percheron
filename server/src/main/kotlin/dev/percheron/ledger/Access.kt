package dev.percheron.ledger

import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.annotation.Value
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter
import java.security.MessageDigest

/**
 * One shared token for the ledger and the facts, when one is set. A webhook
 * path is left out: its sender cannot hold this token, and proves itself with
 * a signature instead. With no token set every caller is let in, which is
 * right on a laptop and wrong anywhere a stranger can reach the port.
 */
@Component
class AccessFilter(
    @Value("\${percheron.ledger.token:}") private val token: String,
) : OncePerRequestFilter() {
    override fun shouldNotFilter(request: HttpServletRequest): Boolean = token.isEmpty() || request.requestURI.startsWith("/v1/webhooks/")

    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        val given = request.getHeader("Authorization") ?: ""
        if (MessageDigest.isEqual("Bearer $token".toByteArray(), given.toByteArray())) {
            chain.doFilter(request, response)
        } else {
            response.status = HttpServletResponse.SC_UNAUTHORIZED
            response.contentType = "application/json"
            response.writer.write("""{"error":"a bearer token is required"}""")
        }
    }
}
