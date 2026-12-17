package org.iqra.controlplane.security;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.RSASSASigner;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import java.security.KeyPairGenerator;
import java.security.interfaces.RSAPublicKey;
import java.time.Instant;
import java.util.Date;
import org.junit.jupiter.api.Test;
import org.springframework.security.oauth2.jwt.JwtException;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;

class AccessTokensTest {
    @Test
    void requiresSignedTeamTokenForThisApplicationWithExpiry() throws Exception {
        var generator = KeyPairGenerator.getInstance("RSA");
        generator.initialize(2048);
        var keys = generator.generateKeyPair();
        var decoder = NimbusJwtDecoder.withPublicKey((RSAPublicKey) keys.getPublic()).build();
        String team = "https://fixture.cloudflareaccess.com";
        String audience = "admin-dev-fixture";
        decoder.setJwtValidator(AccessTokens.validators(team, audience));
        var signer = new RSASSASigner(keys.getPrivate());
        Instant now = Instant.now();
        Date validUntil = Date.from(now.plusSeconds(120));
        assertEquals("owner@example.test", decoder.decode(token(signer, team, audience, validUntil)).getClaimAsString("email"));
        assertThrows(JwtException.class, () -> decoder.decode(token(signer, team, "other-admin", validUntil)));
        assertThrows(JwtException.class, () -> decoder.decode(token(signer, "https://other.cloudflareaccess.com", audience, validUntil)));
        assertThrows(JwtException.class, () -> decoder.decode(token(signer, team, audience, Date.from(now.minusSeconds(180)))));
        assertThrows(JwtException.class, () -> decoder.decode(token(signer, team, audience, null)));
        var wrongSigner = new RSASSASigner(generator.generateKeyPair().getPrivate());
        assertThrows(JwtException.class, () -> decoder.decode(token(wrongSigner, team, audience, validUntil)));
    }

    private static String token(RSASSASigner signer, String issuer, String audience, Date expiration)
            throws com.nimbusds.jose.JOSEException {
        var claims = new JWTClaimsSet.Builder().issuer(issuer).audience(audience)
                .subject("fixture-user").claim("email", "owner@example.test");
        if (expiration != null) claims.expirationTime(expiration);
        var token = new SignedJWT(new JWSHeader(JWSAlgorithm.RS256), claims.build());
        token.sign(signer);
        return token.serialize();
    }
}
