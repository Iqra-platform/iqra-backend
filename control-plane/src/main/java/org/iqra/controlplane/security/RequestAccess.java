package org.iqra.controlplane.security;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.function.Function;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtException;
import org.springframework.web.filter.OncePerRequestFilter;

final class RequestAccess extends OncePerRequestFilter {
    private static final int MAX_INGEST_BODY = 1_048_576;
    private static final int MAX_SUPPORT_BODY = 25 * 1024;
    private static final int MAX_SETTINGS_BODY = 65_536;
    private final ServiceSignatures signatures;
    private final JwtDecoder access;
    private final Function<String, String> adminRole;
    private final Clock clock;

    RequestAccess(ServiceSignatures signatures, JwtDecoder access, Function<String, String> adminRole, Clock clock) {
        this.signatures = signatures;
        this.access = access;
        this.adminRole = adminRole;
        this.clock = clock;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String path = request.getRequestURI();
        if (path.startsWith("/internal/")) {
            String key = singleHeader(request, "Iqra-Key-Id");
            String signature = singleHeader(request, "Iqra-Signature");
            if (key == null || signature == null || request.getQueryString() != null) {
                reject(response, 401, "session_revoked");
                return;
            }
            int maxBody = path.startsWith("/internal/support/") ? MAX_SUPPORT_BODY : MAX_INGEST_BODY;
            if (request.getContentLengthLong() > maxBody) {
                reject(response, 413, "too_large");
                return;
            }
            byte[] body = request.getInputStream().readNBytes(maxBody + 1);
            if (body.length > maxBody) {
                reject(response, 413, "too_large");
                return;
            }
            if (!signatures.verify(key, signature, request.getMethod(), path, body, clock.instant())) {
                reject(response, 401, "session_revoked");
                return;
            }
            chain.doFilter(new BufferedBody(request, body), response);
            return;
        }
        if (path.startsWith("/admin/")) {
            String token = singleHeader(request, "Cf-Access-Jwt-Assertion");
            String email = null;
            if (access != null && token != null && token.length() <= 8192) {
                try {
                    Object claim = access.decode(token).getClaims().get("email");
                    if (claim instanceof String address && !address.isBlank() && address.length() <= 254) email = address;
                } catch (JwtException ignored) {
                    // Missing and invalid Access identities have the same response.
                }
            }
            String role = email == null ? null : adminRole.apply(email);
            if (role == null) {
                reject(response, 403, "feature_disabled");
                return;
            }
            request.setAttribute("iqra.admin.email", email);
            request.setAttribute("iqra.admin.role", role);
            if (path.equals("/admin/switches") && request.getMethod().equals("PUT")) {
                if (request.getContentLengthLong() > MAX_SETTINGS_BODY) {
                    reject(response, 413, "too_large");
                    return;
                }
                byte[] body = request.getInputStream().readNBytes(MAX_SETTINGS_BODY + 1);
                if (body.length > MAX_SETTINGS_BODY) {
                    reject(response, 413, "too_large");
                    return;
                }
                chain.doFilter(new BufferedBody(request, body), response);
                return;
            }
            chain.doFilter(request, response);
            return;
        }
        if (path.equals("/v1/health") || path.equals("/v1/ready")) {
            chain.doFilter(request, response);
            return;
        }
        reject(response, 404, "not_found");
    }

    private static String singleHeader(HttpServletRequest request, String name) {
        var values = request.getHeaders(name);
        if (!values.hasMoreElements()) return null;
        String value = values.nextElement();
        return values.hasMoreElements() ? null : value;
    }

    private static void reject(HttpServletResponse response, int status, String code) throws IOException {
        response.setStatus(status);
        response.setContentType("application/json");
        response.setHeader("Cache-Control", "no-store");
        response.getWriter().write("{\"error\":\"" + code + "\",\"message\":\"" + code + "\"}");
    }

    private static final class BufferedBody extends HttpServletRequestWrapper {
        private final byte[] body;

        BufferedBody(HttpServletRequest request, byte[] body) {
            super(request);
            this.body = body;
        }

        @Override
        public ServletInputStream getInputStream() {
            var source = new ByteArrayInputStream(body);
            return new ServletInputStream() {
                @Override public boolean isFinished() { return source.available() == 0; }
                @Override public boolean isReady() { return true; }
                @Override public void setReadListener(ReadListener listener) { throw new UnsupportedOperationException(); }
                @Override public int read() { return source.read(); }
                @Override public int read(byte[] target, int offset, int length) { return source.read(target, offset, length); }
            };
        }

        @Override
        public BufferedReader getReader() {
            return new BufferedReader(new InputStreamReader(getInputStream(), StandardCharsets.UTF_8));
        }
    }
}
