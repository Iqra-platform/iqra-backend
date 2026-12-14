package org.iqra.controlplane.security;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.security.oauth2.jwt.BadJwtException;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

class RequestAccessTest {
    private static final String INGEST = "/internal/ingest";
    private final Instant now = Instant.parse("2026-12-14T00:00:00Z");
    private final ServiceSignatures signatures = new ServiceSignatures(
            Map.of("v1", Base64.getUrlEncoder().encodeToString(new byte[32])));
    private final JwtDecoder decoder = token -> switch (token) {
        case "owner", "outsider" -> Jwt.withTokenValue(token).header("alg", "RS256")
                .claim("email", token + "@example.test").build();
        default -> throw new BadJwtException("Invalid fixture");
    };
    private final org.springframework.test.web.servlet.MockMvc mvc = MockMvcBuilders.standaloneSetup(new Fixture())
            .addFilters(new RequestAccess(signatures, decoder,
                    email -> email.equals("owner@example.test") ? "owner" : null, Clock.fixed(now, ZoneOffset.UTC)))
            .build();

    @Test
    void checksSignatureThenPassesExactBodyToMvc() throws Exception {
        String body = "{\"messages\": []}";
        String signature = signatures.sign("v1", "POST", INGEST, body.getBytes(StandardCharsets.UTF_8), now);
        mvc.perform(post(INGEST).content(body)).andExpect(status().isUnauthorized());
        mvc.perform(post(INGEST).header("Iqra-Key-Id", "v1").header("Iqra-Signature", signature)
                        .content(body).contentType("text/plain"))
                .andExpect(status().isOk()).andExpect(content().string(body));
        mvc.perform(post(INGEST).header("Iqra-Key-Id", "v1").header("Iqra-Signature", signature)
                        .content(body + " "))
                .andExpect(status().isUnauthorized());
        mvc.perform(post(INGEST).header("Iqra-Key-Id", "v1").header("Iqra-Signature", signature, signature).content(body))
                .andExpect(status().isUnauthorized());
        mvc.perform(post(INGEST).header("Iqra-Key-Id", "v1").header("Iqra-Signature", signature)
                        .content(new byte[1_048_577]))
                .andExpect(status().isPayloadTooLarge());
    }

    @Test
    void requiresBothAnAccessIdentityAndAnAdminRole() throws Exception {
        mvc.perform(get("/admin/readers")).andExpect(status().isForbidden());
        mvc.perform(get("/admin/readers").header("Cf-Access-Jwt-Assertion", "outsider")).andExpect(status().isForbidden());
        mvc.perform(get("/admin/readers").header("Cf-Access-Jwt-Assertion", "wrong-audience"))
                .andExpect(status().isForbidden());
        mvc.perform(get("/admin/readers").header("Cf-Access-Jwt-Assertion", "owner"))
                .andExpect(status().isOk()).andExpect(content().string("owner@example.test"));
    }

    @RestController
    static class Fixture {
        @PostMapping(INGEST)
        String echo(@RequestBody String body) {
            return body;
        }

        @GetMapping("/admin/readers")
        String reader(@RequestAttribute("iqra.admin.email") String email) {
            return email;
        }
    }
}
