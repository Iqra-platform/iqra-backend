package org.iqra.controlplane.support;

import java.time.Instant;

final class SupportException extends RuntimeException {
    final int status;
    final String code;
    final Instant retryAt;
    final long retryAfter;

    SupportException(int status, String code) {
        this(status, code, null, 0);
    }

    SupportException(int status, String code, Instant retryAt, long retryAfter) {
        super(code);
        this.status = status;
        this.code = code;
        this.retryAt = retryAt;
        this.retryAfter = retryAfter;
    }
}
