package org.iqra.controlplane.security;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcOperations;
import org.springframework.security.oauth2.jwt.JwtDecoder;

@Configuration(proxyBeanMethods = false)
class SecurityConfiguration {
    @Bean
    ServiceSignatures serviceSignatures(@Value("${CP_HMAC_KEY_v1:}") String key) {
        return new ServiceSignatures(key.isBlank() ? Map.of() : Map.of("v1", key));
    }

    @Bean
    RequestAccess requestAccess(ServiceSignatures signatures, ObjectProvider<JwtDecoder> jwt,
                                ObjectProvider<JdbcOperations> jdbc,
                                @Value("${IQRA_ACCESS_ISSUER:}") String issuer,
                                @Value("${IQRA_ACCESS_AUDIENCE:}") String audience) {
        JwtDecoder access = jwt.getIfAvailable();
        if (access == null && (!issuer.isBlank() || !audience.isBlank())) access = AccessTokens.decoder(issuer, audience);
        return new RequestAccess(signatures, access, email -> {
            JdbcOperations db = jdbc.getIfAvailable();
            if (db == null) return null;
            List<String> roles = db.queryForList(
                    "SELECT role FROM iqra.admin_users WHERE email = ?", String.class, email);
            return roles.isEmpty() ? null : roles.getFirst();
        }, Clock.systemUTC());
    }
}
