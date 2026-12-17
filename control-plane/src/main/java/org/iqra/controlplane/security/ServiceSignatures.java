package org.iqra.controlplane.security;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Implements the existing Iqra service signature wire format over the raw HTTP body. */
public final class ServiceSignatures {
    private static final String ALGORITHM = "HmacSHA256";
    private static final long MAX_SKEW_SECONDS = 300;
    private static final HexFormat HEX = HexFormat.of();
    private static final Pattern HEADER = Pattern.compile("t=([0-9]{1,11}),v1=([0-9a-fA-F]{64})");
    private static final Pattern KEY_ID = Pattern.compile("[A-Za-z0-9_-]{1,32}");
    private static final Pattern METHOD = Pattern.compile("[A-Z]{1,16}");
    private static final Pattern PATH = Pattern.compile("/internal/[A-Za-z0-9_/-]+");

    private final Map<String, SecretKeySpec> keys;

    public ServiceSignatures(Map<String, String> base64UrlKeys) {
        var loaded = new HashMap<String, SecretKeySpec>();
        base64UrlKeys.forEach((id, encoded) -> {
            if (!KEY_ID.matcher(id).matches()) {
                throw new IllegalArgumentException("Invalid service key identifier");
            }
            byte[] key;
            try {
                key = Base64.getUrlDecoder().decode(encoded);
            } catch (IllegalArgumentException error) {
                throw new IllegalArgumentException("Invalid service signing key");
            }
            if (key.length != 32) {
                throw new IllegalArgumentException("Invalid service signing key");
            }
            loaded.put(id, new SecretKeySpec(key, ALGORITHM));
        });
        this.keys = Map.copyOf(loaded);
    }

    public String sign(String keyId, String method, String rawPath, byte[] body, Instant time) {
        SecretKeySpec key = keys.get(keyId);
        String timestamp = Long.toString(time.getEpochSecond());
        if (key == null || !validTarget(method, rawPath) || time.getEpochSecond() < 0 || timestamp.length() > 11) {
            throw new IllegalArgumentException("Invalid service signature target");
        }
        return "t=" + timestamp + ",v1=" + HEX.formatHex(mac(key, timestamp, method, rawPath, body));
    }

    public boolean verify(String keyId, String signature, String method, String rawPath, byte[] body, Instant time) {
        if (keyId == null || signature == null || !validTarget(method, rawPath)) {
            return false;
        }
        SecretKeySpec key = keys.get(keyId);
        var header = HEADER.matcher(signature);
        if (key == null || !header.matches()) {
            return false;
        }
        String timestamp = header.group(1);
        long signedAt = Long.parseLong(timestamp);
        long now = time.getEpochSecond();
        if (signedAt < now - MAX_SKEW_SECONDS || signedAt > now + MAX_SKEW_SECONDS) {
            return false;
        }
        return MessageDigest.isEqual(mac(key, timestamp, method, rawPath, body), HEX.parseHex(header.group(2)));
    }

    private static boolean validTarget(String method, String path) {
        return method != null && path != null && METHOD.matcher(method).matches() && PATH.matcher(path).matches();
    }

    private static byte[] mac(SecretKeySpec key, String timestamp, String method, String path, byte[] body) {
        try {
            String bodyHash = HEX.formatHex(MessageDigest.getInstance("SHA-256").digest(body));
            byte[] canonical = String.join("\n", timestamp, method, path, bodyHash).getBytes(StandardCharsets.UTF_8);
            Mac hmac = Mac.getInstance(ALGORITHM);
            hmac.init(key);
            return hmac.doFinal(canonical);
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("Service signature unavailable", error);
        }
    }
}
