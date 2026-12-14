package org.iqra.controlplane.security;

import java.net.URI;
import java.time.Instant;
import java.util.List;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtClaimValidator;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.client.RestTemplate;

public final class AccessTokens {
    private AccessTokens() {}

    public static JwtDecoder decoder(String issuer, String audience) {
        URI team = URI.create(issuer);
        if (!"https".equals(team.getScheme()) || team.getHost() == null
                || !team.getHost().matches("[a-z0-9-]+\\.cloudflareaccess\\.com")
                || !issuer.equals("https://" + team.getHost()) || audience.isBlank()) {
            throw new IllegalArgumentException("Configure the Cloudflare Access team URL and application audience");
        }
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(3000);
        requests.setReadTimeout(3000);
        var decoder = NimbusJwtDecoder.withJwkSetUri(issuer + "/cdn-cgi/access/certs")
                .restOperations(new RestTemplate(requests)).build();
        decoder.setJwtValidator(validators(issuer, audience));
        return decoder;
    }

    static OAuth2TokenValidator<Jwt> validators(String issuer, String audience) {
        return new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(issuer),
                new JwtClaimValidator<List<String>>("aud", aud -> aud != null && aud.contains(audience)),
                new JwtClaimValidator<Instant>("exp", expires -> expires != null));
    }
}
