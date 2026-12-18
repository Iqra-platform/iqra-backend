package org.iqra.controlplane;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.sql.Connection;
import java.sql.DriverManager;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.Map;
import java.util.UUID;
import liquibase.Contexts;
import liquibase.LabelExpression;
import liquibase.Liquibase;
import liquibase.database.core.PostgresDatabase;
import liquibase.database.jvm.JdbcConnection;
import liquibase.resource.ClassLoaderResourceAccessor;
import org.iqra.controlplane.gateway.GatewayClient;
import org.iqra.controlplane.admin.CouponService;
import org.iqra.controlplane.admin.VerifiedPaymentLedger;
import org.iqra.controlplane.security.ServiceSignatures;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.TestMethodOrder;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.Network;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.utility.DockerImageName;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@Testcontainers(disabledWithoutDocker = true)
@ActiveProfiles("service")
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = "iqra.campaign.in-app-delivery-enabled=true")
class ControlPlanePostgresHttpTest {
    private static final String KEY = Base64.getUrlEncoder().encodeToString(new byte[32]);
    private static final String INGEST = "/internal/ingest";
    private static final String LOGIN = "fixture_service";
    private static final String PASSWORD = "fixture-service-password";

    @Container
    static final PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:16-alpine")
            .withNetwork(Network.newNetwork()).withNetworkAliases("postgres-fixture");

    @Autowired TestRestTemplate http;
    @Autowired JdbcTemplate db;
    @Autowired CouponService coupons;
    @Autowired VerifiedPaymentLedger payments;
    @Autowired ObjectMapper json;
    @Autowired ServiceSignatures signatures;
    @MockitoBean GatewayClient gateway;
    @MockitoBean JwtDecoder access;

    @DynamicPropertySource
    static void settings(DynamicPropertyRegistry settings) {
        settings.add("IQRA_COUPON_REDEMPTION_ENABLED", () -> true);
        settings.add("IQRA_COUPON_HMAC_KEY", () -> Base64.getEncoder().encodeToString(new byte[32]));
        settings.add("iqra.plans.writes-enabled", () -> true);
        settings.add("CP_HMAC_KEY_v1", () -> KEY);
        settings.add("IQRA_DB_JDBC_URL", postgres::getJdbcUrl);
        settings.add("IQRA_DB_USER", () -> LOGIN);
        settings.add("IQRA_DB_PASSWORD", () -> PASSWORD);
    }

    @BeforeAll
    static void migrate() throws Exception {
        migrate("bootstrap.sql", "public", "public", false);
        migrate("db.changelog-master.yaml", "iqra", "iqra_migrations", true);
        try (var connection = owner(); var statement = connection.createStatement()) {
            statement.execute("CREATE ROLE fixture_service LOGIN PASSWORD 'fixture-service-password'");
            statement.execute("GRANT iqra_app TO fixture_service");
            statement.execute("INSERT INTO iqra.admin_users(email, role) VALUES ('owner@example.com','owner'),('support@example.com','support')");
        }
    }

    @Test
    void writesValidSiblingsExactlyOnceAndFencesLateEventsByAccountGeneration() throws Exception {
        String rk = "synthetic-reading";
        String old = "155e1937-a702-4cef-b28f-35d144bcfe8e";
        String current = "547260ba-7561-40b6-bbd8-ca2ba5d877bb";
        var usage = daily(1, old, rk);
        var createOld = create(2, old, rk, "old-reader@example.com");
        var invalid = json.createObjectNode().put("kind", "account.created").put("body", "fixture should never be stored");

        var denied = http.postForEntity(INGEST, "{\"messages\":[]}", JsonNode.class);
        assertEquals(401, denied.getStatusCode().value());
        var mixed = send(usage, invalid, createOld);
        assertEquals(400, mixed.getStatusCode().value());
        assertEquals("[1]", body(mixed).path("invalidIndices").toString());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.reader_usage_daily WHERE account_id=?", UUID.fromString(old)));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.ingest_dead_letters WHERE reason_code='schema_validation' AND event_id IS NULL"));
        assertEquals("old-reader@example.com", db.queryForObject("SELECT email FROM iqra.accounts WHERE id=?", String.class, UUID.fromString(old)));
        var repeated = send(usage, createOld);
        assertEquals(0, body(repeated).path("accepted").asInt(-1));
        assertEquals(2, body(repeated).path("duplicates").asInt(-1));

        var createCurrent = create(4, current, rk, "new-reader@example.com");
        var deletedOld = event(3, "account.deleted", old, rk)
                .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false);
        assertEquals(200, send(createCurrent, deletedOld).getStatusCode().value());
        assertEquals(200, send(create(6, old, rk, "retired@example.com"), daily(7, old, rk)).getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.reader_usage_daily WHERE account_id=?", UUID.fromString(old)));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.accounts WHERE id=? AND email IS NULL AND deleted_at IS NOT NULL", UUID.fromString(old)));
        assertEquals("new-reader@example.com", db.queryForObject("SELECT email FROM iqra.accounts WHERE id=?", String.class, UUID.fromString(current)));
        assertEquals(2, scalar("SELECT count(*) FROM iqra.accounts WHERE rk=?", rk));

        // A later delivery can contain an older state transition. The newer event remains authoritative.
        var suspended = event(9, "account.state", current, rk).put("from", "active").put("to", "suspended")
                .put("until", Instant.now().plusSeconds(3600).toEpochMilli()).put("reason", "fixture");
        var olderState = event(8, "account.state", current, rk).put("from", "throttled").put("to", "active")
                .putNull("until").put("reason", "fixture");
        assertEquals(200, send(suspended, olderState).getStatusCode().value());
        assertEquals("suspended", db.queryForObject("SELECT state FROM iqra.accounts WHERE id=?", String.class, UUID.fromString(current)));
        assertEquals(200, http.getForEntity("/v1/ready", JsonNode.class).getStatusCode().value());
    }

    @Test
    void retriesAfterAnUnavailablePartitionWithoutPartialMutation() throws Exception {
        String rk = "synthetic-retry";
        String account = "571184c5-5d64-4f6e-96b4-a467710ad6e1";
        var create = create(20, account, rk, "retry-reader@example.com");
        LocalDate day = LocalDate.now(ZoneOffset.UTC).plusMonths(4);
        var report = daily(21, account, rk).put("day", day.toString());
        assertEquals(503, send(create, report).getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.accounts WHERE id=?", UUID.fromString(account)));
        assertEquals(0, scalar("SELECT count(*) FROM iqra.processed_events WHERE event_id=?", create.path("id").asText()));

        try (var connection = owner(); var statement = connection.createStatement()) {
            statement.execute("SET ROLE iqra_migrator");
            try (var ensure = connection.prepareStatement("SELECT iqra.ensure_reader_usage_daily_partition(?)")) {
                ensure.setObject(1, day);
                ensure.execute();
            }
        }
        var retry = send(create, report);
        assertEquals(200, retry.getStatusCode().value());
        assertEquals(2, body(retry).path("accepted").asInt(-1));
    }

    @Test
    void publishesAdminBackupSettingsAndReplaysAnUnconfirmedDeliveryBeforeTheNextChange() throws Exception {
        when(access.decode("owner-fixture")).thenReturn(Jwt.withTokenValue("owner-fixture").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        when(access.decode("support-fixture")).thenReturn(Jwt.withTokenValue("support-fixture").header("alg", "RS256")
                .claim("email", "support@example.com").build());
        String interval = "readingSync.checkpointIntervalDays";
        String size = "readingSync.checkpointMaxBytes";
        assertEquals(403, updateSettings("support-fixture", interval, 3).getStatusCode().value());
        assertEquals(400, updateSettings("owner-fixture", interval, 8).getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.audit_log WHERE target_type='control_settings'"));

        var published = new java.util.ArrayList<JsonNode>();
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> ok = mock(java.net.http.HttpResponse.class);
        when(ok.statusCode()).thenReturn(204);
        when(gateway.send(eq("PUT"), eq("/internal/switches"), any(byte[].class))).thenAnswer(call -> {
            byte[] raw = call.getArgument(2);
            assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='control_settings.requested'"
                    + " AND target_id=(SELECT pending->>'id' FROM iqra.admin_control_settings WHERE id)"));
            published.add(json.readTree(raw));
            if (published.size() == 1) throw new java.io.IOException("fixture interrupted the response");
            return ok;
        });

        assertEquals(503, updateSettings("owner-fixture", interval, 3).getStatusCode().value());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.admin_control_settings WHERE pending IS NOT NULL"));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='control_settings.unconfirmed'"));
        assertEquals(0, settings("owner-fixture").path("limits").path("free").size());

        assertEquals(204, updateSettings("owner-fixture", size, 1_048_576).getStatusCode().value());
        assertEquals(3, published.size());
        assertEquals(published.get(0), published.get(1));
        assertEquals(1, published.get(1).path("controlRevision").asInt());
        assertEquals(2, published.get(2).path("controlRevision").asInt());
        var confirmed = settings("owner-fixture").path("limits").path("free");
        assertEquals(published.get(2).path("limits").path("free"), confirmed);
        assertEquals(3, confirmed.path(interval).asInt());
        assertEquals(1_048_576, confirmed.path(size).asInt());
        assertEquals(2, scalar("SELECT count(DISTINCT target_id) FROM iqra.audit_log WHERE action='control_settings.applied'"));
        assertEquals(0, scalar("SELECT count(*) FROM iqra.admin_control_settings WHERE pending IS NOT NULL"));
    }

    private JsonNode settings(String token) {
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", token);
        return body(http.exchange("/admin/switches", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
    }

    @Test
    void manualCheckpointRequiresOwnerAndAuditsOneRetriedRequest() throws Exception {
        when(access.decode("checkpoint-owner")).thenReturn(Jwt.withTokenValue("checkpoint-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        when(access.decode("checkpoint-support")).thenReturn(Jwt.withTokenValue("checkpoint-support").header("alg", "RS256")
                .claim("email", "support@example.com").build());
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Idempotency-Key", "51c884b2-6afe-4dec-a903-74e210d24600");
        headers.set("Cf-Access-Jwt-Assertion", "checkpoint-support");
        assertEquals(403, http.postForEntity("/admin/checkpoint",
                new HttpEntity<>(Map.of("reason", "Synthetic checkpoint"), headers), JsonNode.class).getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.audit_log WHERE target_type='reading_checkpoint'"));
        headers.set("Cf-Access-Jwt-Assertion", "checkpoint-owner");
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> queued = mock(java.net.http.HttpResponse.class);
        when(queued.statusCode()).thenReturn(202);
        when(queued.body()).thenReturn("""
                {"revision":6,"backedUpRevision":0,"nextRunAt":1000,"failures":0,"outcome":"accepted"}
                """.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        var forwarded = new java.util.ArrayList<JsonNode>();
        when(gateway.send(eq("POST"), eq("/internal/checkpoint"), any(byte[].class))).thenAnswer(call -> {
            forwarded.add(json.readTree((byte[]) call.getArgument(2)));
            return queued;
        });
        var request = new HttpEntity<>(Map.of("reason", "Synthetic checkpoint"), headers);
        assertEquals(202, http.postForEntity("/admin/checkpoint", request, JsonNode.class).getStatusCode().value());
        assertEquals(202, http.postForEntity("/admin/checkpoint", request, JsonNode.class).getStatusCode().value());
        assertEquals(409, http.postForEntity("/admin/checkpoint",
                new HttpEntity<>(Map.of("reason", "Changed reason"), headers), JsonNode.class).getStatusCode().value());
        assertEquals(2, forwarded.size());
        assertEquals(forwarded.get(0), forwarded.get(1));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='checkpoint.requested'"));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='checkpoint.acknowledged'"));
    }

    private ResponseEntity<JsonNode> updateSettings(String token, String key, int value) {
        var patch = json.createObjectNode().put("reason", "synthetic admin settings test");
        patch.putObject("limits").putObject("free").put(key, value);
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", token);
        headers.setContentType(MediaType.APPLICATION_JSON);
        return http.exchange("/admin/switches", HttpMethod.PUT, new HttpEntity<>(patch, headers), JsonNode.class);
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "IQRA_TEST_CONTAINER_IMAGE", matches = ".+")
    void bootsPackagedDevCandidateWithinItsRuntimeLimits() throws Exception {
        try (var candidate = new GenericContainer<>(DockerImageName.parse(System.getenv("IQRA_TEST_CONTAINER_IMAGE")))
                .withNetwork(postgres.getNetwork()).withExposedPorts(9091)
                .withEnv("PORT", "9091").withEnv("SPRING_PROFILES_ACTIVE", "service")
                .withEnv("IQRA_DB_JDBC_URL", "jdbc:postgresql://postgres-fixture:5432/" + postgres.getDatabaseName())
                .withEnv("IQRA_DB_USER", LOGIN).withEnv("IQRA_DB_PASSWORD", PASSWORD)
                .withEnv("CP_HMAC_KEY_v1", KEY)
                .withCreateContainerCmdModifier(cmd -> cmd.getHostConfig().withMemory(512L * 1024 * 1024).withNanoCPUs(1_000_000_000L))
                .waitingFor(Wait.forHttp("/v1/ready").forPort(9091))) {
            candidate.start();
            var client = new TestRestTemplate();
            String origin = "http://" + candidate.getHost() + ":" + candidate.getMappedPort(9091);
            assertEquals(200, client.getForEntity(origin + "/v1/ready", JsonNode.class).getStatusCode().value());
            assertEquals(403, client.getForEntity(origin + "/admin/switches", JsonNode.class).getStatusCode().value());
            var headers = new HttpHeaders();
            headers.setContentType(MediaType.APPLICATION_JSON);
            byte[] bytes = "{\"messages\":[]}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
            assertEquals(401, client.postForEntity(origin + INGEST, new HttpEntity<>(bytes, headers), JsonNode.class)
                    .getStatusCode().value());
            headers.set("Iqra-Key-Id", "v1");
            headers.set("Iqra-Signature", signatures.sign("v1", "POST", INGEST, bytes, Instant.now()));
            assertEquals(400, client.postForEntity(origin + INGEST, new HttpEntity<>(bytes, headers), JsonNode.class)
                    .getStatusCode().value());
            String accountId = "ecbe1982-6c92-4262-97b6-87d4231407a0";
            var fixture = json.createObjectNode();
            fixture.putArray("messages").add(create(91, accountId, "packaged-reader", "synthetic@example.com"));
            var admitted = packagedPost(client, origin, INGEST, fixture);
            assertEquals(200, admitted.getStatusCode().value(), () -> String.valueOf(admitted.getBody()));
            var firstDelivery = body(admitted);
            assertEquals(1, firstDelivery.path("accepted").asInt());
            assertEquals(1, body(packagedPost(client, origin, INGEST, fixture)).path("duplicates").asInt());

            var support = json.createObjectNode().put("accountId", accountId).put("rk", "packaged-reader");
            support.putObject("input").put("key", "packaged-ticket").put("kind", "idea")
                    .put("subject", "اقتراح تجريبي").put("body", "Synthetic content");
            String path = "/internal/support/create";
            var unsigned = new HttpHeaders();
            unsigned.setContentType(MediaType.APPLICATION_JSON);
            assertEquals(401, client.postForEntity(origin + path,
                    new HttpEntity<>(json.writeValueAsBytes(support), unsigned), JsonNode.class).getStatusCode().value());
            var ticket = packagedPost(client, origin, path, support);
            assertEquals(201, ticket.getStatusCode().value());
            assertEquals(body(ticket), body(packagedPost(client, origin, path, support)));
        }
    }


    private ResponseEntity<JsonNode> packagedPost(TestRestTemplate client, String origin, String path, JsonNode data)
            throws Exception {
        byte[] bytes = json.writeValueAsBytes(data);
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Iqra-Key-Id", "v1");
        headers.set("Iqra-Signature", signatures.sign("v1", "POST", path, bytes, Instant.now()));
        return client.postForEntity(origin + path, new HttpEntity<>(bytes, headers), JsonNode.class);
    }

    @Test
    void supportUsesAccountQuotaAndPersistsPrivateReplyAndDeletion() throws Exception {
        String a = "ecbe1982-6c92-4262-97b6-87d423140770";
        String b = "ecbe1982-6c92-4262-97b6-87d423140771";
        assertEquals(200, send(create(30, a, "support-a", "one@example.com"),
                create(31, b, "support-b", "two@example.com")).getStatusCode().value());
        var input = json.createObjectNode().put("key", "fixture-1").put("kind", "idea")
                .put("subject", "ع".repeat(81)).put("body", "private support text");
        assertEquals(422, support("create", a, "support-a", input).getStatusCode().value());
        input.put("subject", "ع".repeat(80));
        var first = support("create", a, "support-a", input);
        assertEquals(201, first.getStatusCode().value());
        var created = body(first);
        assertEquals(created, body(support("create", a, "support-a", input)));
        input.put("body", "other text");
        assertEquals(409, support("create", a, "support-a", input).getStatusCode().value());
        input.put("key", "fixture-2");
        var denied = support("create", a, "support-a", input);
        assertEquals(429, denied.getStatusCode().value());
        assertNotNull(denied.getHeaders().getFirst("Retry-After"));
        assertNotNull(Instant.parse(body(denied).path("retryAt").asText()));
        var ticketId = created.path("id").asText();
        var query = json.createObjectNode().put("id", ticketId);
        assertEquals(404, support("detail", b, "support-b", query).getStatusCode().value());
        assertEquals(201, support("create", b, "support-b", input).getStatusCode().value());

        var jwt = Jwt.withTokenValue("support-fixture").header("alg", "RS256")
                .claim("email", "support@example.com").build();
        when(access.decode("support-fixture")).thenReturn(jwt);
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Cf-Access-Jwt-Assertion", "support-fixture");
        String customerPath = "/admin/tickets/" + ticketId + "/customer";
        assertEquals(403, http.getForEntity(customerPath, JsonNode.class).getStatusCode().value());
        db.update("""
                INSERT INTO iqra.subscriptions(id, account_id, plan_code, source, status, external_ref)
                VALUES (?, ?, 'subscriber', 'manual', 'active', ?)
                """, UUID.randomUUID(), UUID.fromString(a), "private-fixture-ref");
        db.update("""
                INSERT INTO iqra.subscriptions(id, account_id, plan_code, source, status)
                VALUES (?, ?, 'subscriber', 'web', 'unrelated')
                """, UUID.randomUUID(), UUID.fromString(b));
        var customer = body(http.exchange(customerPath, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(a, customer.path("accountId").asText());
        assertEquals(1, customer.path("subscriptions").size());
        assertEquals("manual", customer.path("subscriptions").get(0).path("source").asText());
        assertFalse(customer.has("email"));
        assertFalse(customer.path("subscriptions").get(0).has("externalRef"));
        String customersPath = "/admin/customers?accountId=" + a + "&limit=1";
        assertEquals(403, http.getForEntity(customersPath, JsonNode.class).getStatusCode().value());
        var listed = body(http.exchange(customersPath, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(1, listed.path("items").size());
        assertEquals(a, listed.path("items").get(0).path("id").asText());
        assertEquals("o•••@example.com", listed.path("items").get(0).path("maskedEmail").asText());
        assertFalse(listed.path("items").get(0).has("email"));
        assertTrue(listed.path("nextCursor").isNull());
        var numbered = body(http.exchange(customersPath + "&page=1&includeTotal=true", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(1, numbered.path("total").asInt());
        assertEquals(a, numbered.path("items").get(0).path("id").asText());
        String emailPath = "/admin/customers/" + a + "/email";
        var reason = json.createObjectNode().put("reason", "support");
        assertEquals(403, http.postForEntity(emailPath, new HttpEntity<>(reason, headers), JsonNode.class).getStatusCode().value());
        when(access.decode("customer-owner")).thenReturn(Jwt.withTokenValue("customer-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var ownerHeaders = new HttpHeaders();
        ownerHeaders.setContentType(MediaType.APPLICATION_JSON);
        ownerHeaders.set("Cf-Access-Jwt-Assertion", "customer-owner");
        var revealed = http.postForEntity(emailPath, new HttpEntity<>(reason, ownerHeaders), JsonNode.class);
        assertEquals(200, revealed.getStatusCode().value());
        assertEquals("one@example.com", body(revealed).path("email").asText());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='customer.email.reveal' AND target_id=?", a));
        var audit = body(http.exchange("/admin/audit?action=customer.email.reveal&targetId=" + a + "&page=1&includeTotal=true", HttpMethod.GET, new HttpEntity<>(ownerHeaders), JsonNode.class));
        assertEquals(1, audit.path("total").asInt());
        assertEquals("customer.email.reveal", audit.path("items").get(0).path("action").asText());
        assertFalse(audit.path("items").get(0).has("before"));
        var lookup = json.createObjectNode().put("email", "ONE@example.com");
        assertEquals(403, http.postForEntity("/admin/customers/search", new HttpEntity<>(lookup, headers), JsonNode.class).getStatusCode().value());
        var matches = body(http.postForEntity("/admin/customers/search", new HttpEntity<>(lookup, ownerHeaders), JsonNode.class));
        assertEquals(a, matches.get(0).path("id").asText());
        assertFalse(matches.get(0).has("email"));
        String subscriptionsPath = "/admin/customer-subscriptions?accountId=" + a + "&source=manual";
        var subscribed = body(http.exchange(subscriptionsPath, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(1, subscribed.path("items").size());
        assertEquals(a, subscribed.path("items").get(0).path("account").path("id").asText());
        assertFalse(subscribed.path("items").get(0).has("externalRef"));
        assertEquals(400, http.exchange("/admin/customers?from=2026-12-17&through=2026-12-16",
                HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class).getStatusCode().value());
        var pageOne = body(http.exchange("/admin/customers?limit=1",
                HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertTrue(pageOne.path("nextCursor").isTextual());
        var pageTwo = body(http.exchange("/admin/customers?limit=1&cursor=" + pageOne.path("nextCursor").asText(),
                HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(1, pageTwo.path("items").size());
        assertFalse(pageOne.path("items").get(0).path("id").equals(pageTwo.path("items").get(0).path("id")));
        headers.set("Idempotency-Key", "staff-fixture");
        var update = json.createObjectNode().put("revision", 1).put("status", "needs_details")
                .put("body", "Can you send more details?");
        String updatePath = "/admin/tickets/" + ticketId + "/updates";
        var response = http.postForEntity(updatePath, new HttpEntity<>(update, headers), JsonNode.class);
        assertEquals(200, response.getStatusCode().value());
        assertEquals(body(response), body(http.postForEntity(updatePath, new HttpEntity<>(update, headers), JsonNode.class)));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.support_updates WHERE ticket_id=?", UUID.fromString(ticketId)));
        var own = body(support("detail", a, "support-a", query));
        assertEquals("needs_details", own.path("status").asText());
        assertEquals(2, own.path("messages").size());

        var notificationInput = json.createObjectNode().put("locale", "ar");
        var notificationFeed = body(support("inbox", a, "support-a", notificationInput));
        assertEquals(1, notificationFeed.path("unreadCount").asInt());
        var notification = notificationFeed.path("items").get(0);
        assertEquals("support", notification.path("source").asText());
        assertEquals(ticketId, notification.path("target").path("ticketId").asText());
        assertEquals(0, body(support("inbox", b, "support-b", notificationInput)).path("unreadCount").asInt());
        var readThrough = json.createObjectNode().put("through", notificationFeed.path("cutoff").asText());
        assertEquals(409, support("read-inbox", b, "support-b", readThrough).getStatusCode().value());

        headers.set("Idempotency-Key", "staff-second");
        update.put("revision", 2).remove("status");
        update.put("body", "A new update");
        assertEquals(200, http.postForEntity(updatePath, new HttpEntity<>(update, headers), JsonNode.class)
                .getStatusCode().value());
        assertEquals(204, support("read-inbox", a, "support-a", readThrough).getStatusCode().value());
        notificationInput.put("unread", true);
        var unread = body(support("inbox", a, "support-a", notificationInput));
        assertEquals(1, unread.path("unreadCount").asInt());
        assertEquals(1, unread.path("items").size());

        var deleted = event(32, "account.deleted", a, "support-a")
                .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false);
        assertEquals(200, send(deleted).getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.support_tickets WHERE account_id=?", UUID.fromString(a)));
        assertEquals(404, http.exchange(customerPath, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class)
                .getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.support_updates WHERE ticket_id=?", UUID.fromString(ticketId)));
        assertEquals(0, scalar("SELECT count(*) FROM iqra.support_receipts WHERE account_id=?", UUID.fromString(a)));
    }

    @Test
    void ownerCanChangeSupportQuotaWithRevisionAndAudit() throws Exception {
        String path = "/admin/support/policy";
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Cf-Access-Jwt-Assertion", "support-fixture");
        when(access.decode("support-fixture")).thenReturn(Jwt.withTokenValue("support-fixture").header("alg", "RS256")
                .claim("email", "support@example.com").build());
        when(access.decode("owner-fixture")).thenReturn(Jwt.withTokenValue("owner-fixture").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        assertEquals(403, http.exchange(path, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class)
                .getStatusCode().value());
        var invalid = json.createObjectNode().put("revision", 0).put("reason", "Policy test")
                .put("cooldownSeconds", 3600).put("perHour", 6).put("perDay", 5);
        assertEquals(403, http.exchange(path, HttpMethod.PUT, new HttpEntity<>(invalid, headers), JsonNode.class)
                .getStatusCode().value());
        headers.set("Cf-Access-Jwt-Assertion", "owner-fixture");
        var initial = body(http.exchange(path, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(0, initial.path("revision").asLong());
        assertEquals(60, initial.path("cooldownSeconds").asInt());
        assertEquals(422, http.exchange(path, HttpMethod.PUT, new HttpEntity<>(invalid, headers), JsonNode.class)
                .getStatusCode().value());

        var edit = invalid.deepCopy().put("perHour", 3);
        var changed = http.exchange(path, HttpMethod.PUT, new HttpEntity<>(edit, headers), JsonNode.class);
        assertEquals(200, changed.getStatusCode().value());
        assertEquals(1, body(changed).path("revision").asLong());
        assertEquals(409, http.exchange(path, HttpMethod.PUT, new HttpEntity<>(edit, headers), JsonNode.class)
                .getStatusCode().value());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='support_policy.updated'"));

        try {
            String account = "ecbe1982-6c92-4262-97b6-87d423140779";
            String rk = "support-policy-a";
            assertEquals(200, send(create(39, account, rk, "policy-reader@example.com")).getStatusCode().value());
            var input = json.createObjectNode().put("key", "policy-1").put("kind", "idea")
                    .put("subject", "Policy test").put("body", "Synthetic test");
            assertEquals(201, support("create", account, rk, input).getStatusCode().value());
            var limited = support("create", account, rk, input.put("key", "policy-2"));
            assertEquals(429, limited.getStatusCode().value());
            org.junit.jupiter.api.Assertions.assertTrue(
                    Integer.parseInt(limited.getHeaders().getFirst("Retry-After")) > 3500);
        } finally {
            edit.put("revision", 1).put("cooldownSeconds", 60);
            assertEquals(200, http.exchange(path, HttpMethod.PUT, new HttpEntity<>(edit, headers), JsonNode.class)
                    .getStatusCode().value());
        }
    }

    private ResponseEntity<JsonNode> support(String action, String account, String rk, JsonNode input) throws Exception {
        String path = "/internal/support/" + action;
        var envelope = json.createObjectNode().put("accountId", account).put("rk", rk);
        envelope.set("input", input);
        byte[] bytes = json.writeValueAsBytes(envelope);
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Iqra-Key-Id", "v1");
        headers.set("Iqra-Signature", signatures.sign("v1", "POST", path, bytes, Instant.now()));
        return http.postForEntity(path, new HttpEntity<>(bytes, headers), JsonNode.class);
    }

    @Test
    void exposesLocalizedPlansToOwners() throws Exception {
        String account = "ecbe1982-6c92-4262-97b6-87d423140772";
        assertEquals(200, send(create(33, account, "catalog-a", "catalog-reader@example.com")
                .put("plan", "subscriber")).getStatusCode().value());
        when(access.decode("catalog-owner")).thenReturn(Jwt.withTokenValue("catalog-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        when(access.decode("catalog-support")).thenReturn(Jwt.withTokenValue("catalog-support").header("alg", "RS256")
                .claim("email", "support@example.com").build());
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", "catalog-support");
        assertEquals(403, http.exchange("/admin/plans", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class)
                .getStatusCode().value());
        headers.set("Cf-Access-Jwt-Assertion", "catalog-owner");
        var catalog = body(http.exchange("/admin/plans", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(true, catalog.path("writable").booleanValue());
        assertEquals(2, catalog.path("plans").size());
        var free = catalog.path("plans").get(0);
        assertEquals("المجانية", free.path("nameAr").asText());
        assertEquals(true, free.path("archiveBlocked").booleanValue());
        var paid = catalog.path("plans").get(1);
        assertEquals("subscriber", paid.path("code").asText());
        assertEquals(1, paid.path("accounts").asInt());
    }

    @Test
    @Order(Integer.MAX_VALUE)
    void stagesIndependentPlanLimitsAndHidesUnconfirmedPlans() throws Exception {
        http.getRestTemplate().setRequestFactory(new org.springframework.http.client.JdkClientHttpRequestFactory());
        when(access.decode("plan-owner")).thenReturn(Jwt.withTokenValue("plan-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var sent = new java.util.ArrayList<JsonNode>();
        @SuppressWarnings("unchecked")
        var ok = (java.net.http.HttpResponse<byte[]>) mock(java.net.http.HttpResponse.class);
        when(ok.statusCode()).thenReturn(204);
        when(gateway.send(eq("PUT"), eq("/internal/switches"), any(byte[].class))).thenAnswer(call -> {
            byte[] bytes = call.getArgument(2);
            sent.add(json.readTree(bytes));
            if (sent.size() == 1) throw new java.io.IOException("fixture interrupted publication");
            return ok;
        });
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Cf-Access-Jwt-Assertion", "plan-owner");
        var catalogPath = "/admin/plans";
        long starting = body(http.exchange(catalogPath, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class))
                .path("revision").asLong();
        var first = json.createObjectNode().put("code", "plus_fixture").put("nameAr", "بلس اختبار")
                .put("nameEn", "Plus fixture").put("templateCode", "subscriber").put("reason", "plan fixture")
                .put("revision", starting);
        headers.set("Idempotency-Key", "first-plan");
        assertEquals(202, http.postForEntity(catalogPath, new HttpEntity<>(first, headers), JsonNode.class)
                .getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.plans WHERE code='plus_fixture'"));
        assertEquals(201, http.postForEntity(catalogPath, new HttpEntity<>(first, headers), JsonNode.class)
                .getStatusCode().value());
        assertEquals(sent.get(0), sent.get(1));
        assertEquals(true, sent.getFirst().path("planCatalog").asBoolean());
        assertEquals(201, http.postForEntity(catalogPath, new HttpEntity<>(first, headers), JsonNode.class)
                .getStatusCode().value());
        first.put("nameEn", "Other fixture");
        assertEquals(409, http.postForEntity(catalogPath, new HttpEntity<>(first, headers), JsonNode.class)
                .getStatusCode().value());

        var second = first.deepCopy().put("code", "premium_fixture").put("nameAr", "بريميوم اختبار")
                .put("nameEn", "Premium fixture").put("revision", starting + 1);
        headers.set("Idempotency-Key", "second-plan");
        assertEquals(201, http.postForEntity(catalogPath, new HttpEntity<>(second, headers), JsonNode.class)
                .getStatusCode().value());
        var before = settings("plan-owner").path("limits");
        var update = json.createObjectNode().put("reason", "plan fixture").put("revision", starting + 2);
        update.putObject("limits").put("session.maxDevices", 9);
        headers.set("Idempotency-Key", "change-limit");
        assertEquals(204, http.exchange(catalogPath + "/plus_fixture/limits", HttpMethod.PUT,
                new HttpEntity<>(update, headers), JsonNode.class).getStatusCode().value());
        var after = settings("plan-owner").path("limits");
        assertEquals(9, after.path("plus_fixture").path("session.maxDevices").asInt());
        assertEquals(before.path("premium_fixture"), after.path("premium_fixture"));
        assertEquals(before.path("free"), after.path("free"));
        assertEquals(before.path("subscriber"), after.path("subscriber"));

        var toggle = json.createObjectNode().put("reason", "plan fixture").put("revision", starting + 3)
                .put("active", false);
        headers.set("Idempotency-Key", "disable-plus");
        assertEquals(204, http.exchange(catalogPath + "/plus_fixture", HttpMethod.PATCH,
                new HttpEntity<>(toggle, headers), JsonNode.class).getStatusCode().value());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.plans WHERE code='plus_fixture' AND NOT active"));
        assertEquals(9, settings("plan-owner").path("limits").path("plus_fixture").path("session.maxDevices").asInt());
        toggle.put("active", true).put("revision", starting + 4);
        headers.set("Idempotency-Key", "enable-plus");
        assertEquals(204, http.exchange(catalogPath + "/plus_fixture", HttpMethod.PATCH,
                new HttpEntity<>(toggle, headers), JsonNode.class).getStatusCode().value());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.plans WHERE code='plus_fixture' AND active"));

        var archive = json.createObjectNode().put("reason", "plan fixture").put("confirmed", true)
                .put("revision", starting + 5);
        headers.set("Idempotency-Key", "archive-free");
        assertEquals(409, http.exchange(catalogPath + "/free", HttpMethod.DELETE,
                new HttpEntity<>(archive, headers), JsonNode.class).getStatusCode().value());
        UUID reference = UUID.randomUUID();
        db.update("INSERT INTO iqra.accounts(id, rk, plan_code) VALUES (?,?,?)", reference, "dynamic-plan-fixture", "plus_fixture");
        headers.set("Idempotency-Key", "archive-referenced");
        assertEquals(409, http.exchange(catalogPath + "/plus_fixture", HttpMethod.DELETE,
                new HttpEntity<>(archive, headers), JsonNode.class).getStatusCode().value());
        db.update("UPDATE iqra.accounts SET plan_code='free' WHERE id=?", reference);
        headers.set("Idempotency-Key", "archive-plus");
        assertEquals(204, http.exchange(catalogPath + "/plus_fixture", HttpMethod.DELETE,
                new HttpEntity<>(archive, headers), JsonNode.class).getStatusCode().value());
        archive.put("revision", starting + 6);
        headers.set("Idempotency-Key", "archive-premium");
        assertEquals(204, http.exchange(catalogPath + "/premium_fixture", HttpMethod.DELETE,
                new HttpEntity<>(archive, headers), JsonNode.class).getStatusCode().value());
        assertEquals(2, scalar("SELECT count(*) FROM iqra.plans WHERE archived_at IS NOT NULL"));
        assertEquals(false, settings("plan-owner").path("limits").has("plus_fixture"));
    }

    @Test
    void previewsOnlyMatchingAccountsAndProtectsCampaignDrafts() throws Exception {
        String older = "ecbe1982-6c92-4262-97b6-87d423140773";
        String newer = "ecbe1982-6c92-4262-97b6-87d423140774";
        assertEquals(200, send(create(34, older, "campaign-older", "older@example.com").put("plan", "subscriber")
                        .put("createdAt", Instant.now().minus(java.time.Duration.ofDays(45)).toEpochMilli()),
                create(35, newer, "campaign-newer", "newer@example.com").put("plan", "subscriber")).getStatusCode().value());
        when(access.decode("campaign-owner")).thenReturn(Jwt.withTokenValue("campaign-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        when(access.decode("campaign-support")).thenReturn(Jwt.withTokenValue("campaign-support").header("alg", "RS256")
                .claim("email", "support@example.com").build());
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Idempotency-Key", "campaign-fixture");
        var input = json.createObjectNode().put("titleAr", "أهلا").put("bodyAr", "اقرأ اليوم")
                .put("titleEn", "Hello").put("bodyEn", "Read today").put("planCode", "subscriber")
                .put("accountAge", "at_least_30_days").put("destination", "library").put("channel", "both");
        headers.set("Cf-Access-Jwt-Assertion", "campaign-support");
        assertEquals(403, http.postForEntity("/admin/campaigns", new HttpEntity<>(input, headers), JsonNode.class)
                .getStatusCode().value());
        headers.set("Cf-Access-Jwt-Assertion", "campaign-owner");
        input.put("titleAr", "ع".repeat(61));
        assertEquals(422, http.postForEntity("/admin/campaigns", new HttpEntity<>(input, headers), JsonNode.class)
                .getStatusCode().value());
        input.put("titleAr", "أهلا");
        var created = http.postForEntity("/admin/campaigns", new HttpEntity<>(input, headers), JsonNode.class);
        assertEquals(201, created.getStatusCode().value());
        assertEquals(body(created), body(http.postForEntity("/admin/campaigns", new HttpEntity<>(input, headers), JsonNode.class)));
        String draft = "/admin/campaigns/" + body(created).path("id").asText();
        var revision = json.createObjectNode().put("revision", 1);
        var preview = body(http.postForEntity(draft + "/preview", new HttpEntity<>(revision, headers), JsonNode.class));
        assertEquals(1, preview.path("matchingAccounts").asInt(-1));
        assertEquals(false, preview.path("deliveryEstimateAvailable").booleanValue());
        input.put("titleEn", "Revised").put("revision", 1);
        var changed = http.exchange(draft, HttpMethod.PUT, new HttpEntity<>(input, headers), JsonNode.class);
        assertEquals(200, changed.getStatusCode().value());
        assertEquals(2, body(changed).path("revision").asInt());
        assertEquals(409, http.postForEntity(draft + "/preview", new HttpEntity<>(revision, headers), JsonNode.class)
                .getStatusCode().value());
        assertEquals(200, send(event(36, "account.deleted", older, "campaign-older")
                .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false),
                event(37, "account.deleted", newer, "campaign-newer")
                .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false)).getStatusCode().value());
    }


    @Test
    void deliversOnlyToConfirmedOptedInAccountsAndKeepsReadCutoffStable() throws Exception {
        String first = "ecbe1982-6c92-4262-97b6-87d423140775";
        String removed = "ecbe1982-6c92-4262-97b6-87d423140776";
        String late = "ecbe1982-6c92-4262-97b6-87d423140777";
        assertEquals(200, send(create(41, first, "delivery-first", "first@example.com"),
                create(42, removed, "delivery-removed", "removed@example.com"),
                create(43, late, "delivery-late", "late@example.com")).getStatusCode().value());

        var empty = json.createObjectNode();
        var firstPreference = body(support("preferences", first, "delivery-first", empty));
        assertEquals(false, firstPreference.path("newsEnabled").asBoolean(true));
        assertEquals(1, firstPreference.path("revision").asInt());
        var optedIn = json.createObjectNode().put("newsEnabled", true).put("revision", 1).put("locale", "ar");
        assertEquals(204, support("set-preferences", first, "delivery-first", optedIn).getStatusCode().value());
        assertEquals(204, support("set-preferences", removed, "delivery-removed", optedIn).getStatusCode().value());
        assertEquals(409, support("set-preferences", first, "delivery-first", optedIn).getStatusCode().value());
        var before = body(support("inbox", first, "delivery-first", empty));

        when(access.decode("delivery-admin")).thenReturn(Jwt.withTokenValue("delivery-admin").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        when(access.decode("delivery-support")).thenReturn(Jwt.withTokenValue("delivery-support").header("alg", "RS256")
                .claim("email", "support@example.com").build());
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Idempotency-Key", "delivery-fixture");
        headers.set("Cf-Access-Jwt-Assertion", "delivery-admin");
        var draft = json.createObjectNode().put("titleAr", "أهلا").put("bodyAr", "Arabic headline")
                .put("titleEn", "Hello").put("bodyEn", "Read today")
                .put("accountAge", "all").put("destination", "support").put("channel", "in_app");
        var created = http.postForEntity("/admin/campaigns", new HttpEntity<>(draft, headers), JsonNode.class);
        assertEquals(201, created.getStatusCode().value());
        var path = "/admin/campaigns/" + body(created).path("id").asText();
        var revision = json.createObjectNode().put("revision", 1);
        var preview = body(http.postForEntity(path + "/preview", new HttpEntity<>(revision, headers), JsonNode.class));
        assertEquals(2, preview.path("eligibleAccounts").asInt(-1));
        var confirm = revision.deepCopy().put("confirmation", preview.path("confirmation").asText()).put("confirmAll", false);
        assertEquals(422, http.postForEntity(path + "/send", new HttpEntity<>(confirm, headers), JsonNode.class)
                .getStatusCode().value());
        confirm.put("confirmAll", true);
        headers.set("Cf-Access-Jwt-Assertion", "delivery-support");
        assertEquals(403, http.postForEntity(path + "/send", new HttpEntity<>(confirm, headers), JsonNode.class)
                .getStatusCode().value());
        headers.set("Cf-Access-Jwt-Assertion", "delivery-admin");
        var optedOut = json.createObjectNode().put("newsEnabled", false).put("revision", 2).put("locale", "en");
        assertEquals(204, support("set-preferences", removed, "delivery-removed", optedOut).getStatusCode().value());
        assertEquals(204, support("set-preferences", late, "delivery-late", optedIn).getStatusCode().value());

        var delivered = http.postForEntity(path + "/send", new HttpEntity<>(confirm, headers), JsonNode.class);
        assertEquals(200, delivered.getStatusCode().value());
        assertEquals(1, body(delivered).path("deliveredAccounts").asInt());
        assertEquals(body(delivered), body(http.postForEntity(path + "/send", new HttpEntity<>(confirm, headers), JsonNode.class)));
        var changed = http.exchange(path, HttpMethod.PUT, new HttpEntity<>(draft.put("revision", 1), headers), JsonNode.class);
        assertEquals(409, changed.getStatusCode().value());
        assertEquals(0, body(support("inbox", removed, "delivery-removed", empty)).path("items").size());
        assertEquals(0, body(support("inbox", late, "delivery-late", empty)).path("items").size());

        var oldCutoff = json.createObjectNode().put("through", before.path("cutoff").asText());
        assertEquals(204, support("read-inbox", first, "delivery-first", oldCutoff).getStatusCode().value());
        var feed = body(support("inbox", first, "delivery-first", json.createObjectNode().put("locale", "ar")));
        var item = feed.path("items").get(0);
        assertEquals(1, feed.path("unreadCount").asInt());
        assertEquals("campaign", item.path("source").asText());
        assertEquals("أهلا", item.path("title").asText());
        assertEquals("contact", item.path("target").path("kind").asText());
        var itemRequest = json.createObjectNode();
        itemRequest.putArray("ids").add(item.path("id").asText());
        assertEquals(204, support("read-inbox", late, "delivery-late", itemRequest).getStatusCode().value());
        assertEquals(1, body(support("inbox", first, "delivery-first", empty)).path("unreadCount").asInt());
        var cutoff = json.createObjectNode().put("through", feed.path("cutoff").asText());
        assertEquals(409, support("read-inbox", late, "delivery-late", cutoff).getStatusCode().value());
        assertEquals(204, support("read-inbox", first, "delivery-first", cutoff).getStatusCode().value());
        assertEquals(0, body(support("inbox", first, "delivery-first", empty)).path("unreadCount").asInt());

        assertEquals(200, send(event(44, "account.deleted", first, "delivery-first")
                .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false),
                event(45, "account.deleted", removed, "delivery-removed")
                        .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false),
                event(46, "account.deleted", late, "delivery-late")
                        .put("deletedAt", Instant.now().toEpochMilli()).put("wipeAppData", false)).getStatusCode().value());
        assertEquals(0, scalar("SELECT count(*) FROM iqra.campaign_inbox WHERE account_id=?", UUID.fromString(first)));
        assertEquals(0, scalar("SELECT count(*) FROM iqra.notification_preferences WHERE account_id=?", UUID.fromString(first)));
    }


    @Test
    void refusesConfirmationWhenAnInAppAudienceExceedsTheLimit() throws Exception {
        try (var connection = owner(); var sql = connection.createStatement()) {
            sql.executeUpdate("""
                    INSERT INTO iqra.accounts(id, rk, created_at, identity_observed)
                    SELECT gen_random_uuid(), 'campaign-cap-' || n, CURRENT_TIMESTAMP, true
                    FROM generate_series(1, 202) AS n
                    """);
            sql.executeUpdate("""
                    INSERT INTO iqra.notification_preferences(account_id, news_enabled, locale, revision)
                    SELECT id, true, 'en', 2 FROM iqra.accounts WHERE rk LIKE 'campaign-cap-%'
                    """);
        }
        try {
            when(access.decode("audience-owner")).thenReturn(Jwt.withTokenValue("audience-owner").header("alg", "RS256")
                    .claim("email", "owner@example.com").build());
            var headers = new HttpHeaders();
            headers.setContentType(MediaType.APPLICATION_JSON);
            headers.set("Idempotency-Key", "audience-cap-fixture");
            headers.set("Cf-Access-Jwt-Assertion", "audience-owner");
            var draft = json.createObjectNode().put("titleAr", "Title").put("bodyAr", "Body")
                    .put("titleEn", "Title").put("bodyEn", "Body").put("planCode", "free")
                    .put("accountAge", "under_7_days").put("destination", "library").put("channel", "in_app");
            var created = http.postForEntity("/admin/campaigns", new HttpEntity<>(draft, headers), JsonNode.class);
            assertEquals(201, created.getStatusCode().value());
            var path = "/admin/campaigns/" + body(created).path("id").asText();
            var revision = json.createObjectNode().put("revision", 1);
            var preview = body(http.postForEntity(path + "/preview", new HttpEntity<>(revision, headers), JsonNode.class));
            assertEquals(202, preview.path("eligibleAccounts").asInt(-1));
            assertEquals(false, preview.path("withinLimit").asBoolean(true));
            assertEquals(true, preview.path("confirmation").isNull());
            assertEquals(0, scalar("SELECT count(*) FROM iqra.campaign_previews WHERE campaign_id=?",
                    UUID.fromString(body(created).path("id").asText())));
        } finally {
            try (var connection = owner(); var sql = connection.createStatement()) {
                sql.executeUpdate("""
                        DELETE FROM iqra.notification_preferences WHERE account_id IN (
                            SELECT id FROM iqra.accounts WHERE rk LIKE 'campaign-cap-%')
                        """);
                sql.executeUpdate("DELETE FROM iqra.accounts WHERE rk LIKE 'campaign-cap-%'");
            }
        }
    }

    private static void migrate(String file, String schema, String history, boolean assumeRole) throws Exception {
        try (var connection = owner()) {
            if (assumeRole) {
                try (var statement = connection.createStatement()) {
                    statement.execute("SET ROLE iqra_migrator");
                }
            }
            var database = new PostgresDatabase();
            database.setConnection(new JdbcConnection(connection));
            database.setDefaultSchemaName(schema);
            database.setLiquibaseSchemaName(history);
            try (var liquibase = new Liquibase("db/changelog/" + file, new ClassLoaderResourceAccessor(), database)) {
                liquibase.update(new Contexts(), new LabelExpression());
            }
        }
    }

    private static Connection owner() throws Exception {
        return DriverManager.getConnection(postgres.getJdbcUrl(), postgres.getUsername(), postgres.getPassword());
    }

    @Test
    void adminUsageReportsAreSavedObservedAndDeduplicateDeniedAccounts() throws Exception {
        String account = "b87f1ac5-cd00-4e72-8122-b5a60c4ada01";
        String key = "usage-report-fixture";
        LocalDate from = LocalDate.now(ZoneOffset.UTC).minusDays(3);
        LocalDate through = from.plusDays(1);
        long eventAt = from.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli();
        var first = daily(501, account, key).put("day", from.toString());
        var second = daily(502, account, key).put("day", through.toString());
        first.putArray("measurements").addObject().put("limitKey", "books.up.bytesPerDay").put("plan", "free")
                .putArray("configured").add(25).add(90);
        ((ObjectNode) first.path("measurements").get(0)).putArray("reached").add(25);
        second.set("measurements", first.path("measurements").deepCopy());
        first.putObject("activity").put("country","EG").put("plan","free");
        second.putObject("activity").put("country","US").put("plan","subscriber");
        second.putObject("syncActivity").put("journalOps",5).put("checkpointRequests",1).put("checkpointUnits",50);
        var denied = event(503, "limit.hit", account, key).put("at", eventAt)
                .put("limit", "books.up.bytesPerDay").put("window", "day")
                .put("value", 70).put("limitValue", 100).put("op", "book.upload");
        var repeat = event(504, "limit.hit", account, key).put("at", eventAt + 1000)
                .put("limit", "books.up.bytesPerDay").put("window", "day")
                .put("value", 70).put("limitValue", 100).put("op", "book.upload");
        assertEquals(200, send(create(500, account, key, "report@example.com"), first, second, denied, repeat).getStatusCode().value());
        assertEquals(200, send(denied).getStatusCode().value());

        when(access.decode("report-owner")).thenReturn(Jwt.withTokenValue("report-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", "report-owner");
        String path = "/admin/reports/usage?from=" + from + "&through=" + through;
        assertEquals(403, http.getForEntity(path, JsonNode.class).getStatusCode().value());
        assertEquals(204, http.exchange(path, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class).getStatusCode().value());
        var refreshed = body(http.exchange(path, HttpMethod.POST, new HttpEntity<>(headers), JsonNode.class));
        assertEquals("observed_only", refreshed.path("coverage").path("status").asText());
        assertEquals(1, refreshed.path("metrics").path("observedAccounts").asInt());
        assertEquals(2, refreshed.path("metrics").path("syncReadOperations").asInt());
        var row = refreshed.path("metrics").path("observedDenials").get(0);
        assertEquals(2, row.path("deniedOperations").asInt());
        assertEquals(1, row.path("deniedAccounts").asInt());
        assertFalse(row.has("reachedThreshold"));
        var thresholds = refreshed.path("metrics").path("settledThresholds");
        assertEquals(2, thresholds.size());
        assertEquals(25, thresholds.get(0).path("threshold").asInt());
        assertEquals(1, thresholds.get(0).path("reachedAccounts").asInt());
        assertEquals(1, thresholds.get(1).path("observedAccounts").asInt());
        assertEquals(0, thresholds.get(1).path("reachedAccounts").asInt());
        assertEquals(5, refreshed.path("metrics").path("journalOps").asInt());
        assertEquals(1, refreshed.path("metrics").path("checkpointRequests").asInt());
        var activity = refreshed.path("metrics").path("activity");
        assertEquals(2, activity.path("trend").size());
        assertTrue(refreshed.path("metrics").path("attention").isObject());
        assertTrue(refreshed.path("metrics").path("collections").isArray());
        assertEquals(1, activity.path("dau").asInt());
        assertEquals(1, activity.path("mau").asInt());
        assertEquals(1, activity.path("dauSubscribers").asInt());
        assertEquals(1, activity.path("countries").size());
        assertEquals("US", activity.path("countries").get(0).path("country").asText());
        assertEquals("US", db.queryForObject("SELECT last_country FROM iqra.accounts WHERE id=?", String.class, UUID.fromString(account)).trim());
        assertEquals(refreshed, body(http.exchange(path, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class)));
        assertEquals(refreshed, body(http.exchange(path, HttpMethod.POST, new HttpEntity<>(headers), JsonNode.class)));
        try (var connection = owner(); var statement = connection.createStatement()) {
            statement.execute("UPDATE iqra.admin_report_snapshots SET generated_at=CURRENT_TIMESTAMP-INTERVAL '2 minutes'");
        }
        String all = "/admin/reports/usage?from=0001-01-01&through=" + through;
        var allTime = body(http.exchange(all, HttpMethod.POST, new HttpEntity<>(headers), JsonNode.class));
        assertTrue(allTime.path("coverage").path("allTime").asBoolean());
        assertFalse(LocalDate.parse(allTime.path("coverage").path("firstObservedDay").asText()).isAfter(from));
        assertTrue(allTime.path("coverage").path("requestedDays").asInt() >= 2);
    }

    @Test
    void couponsClampCalendarMonthsAndAllocateTheFinalClaimOnce() throws Exception {
        String first = "b87f1ac5-cd00-4e72-8122-b5a60c4ada02";
        String second = "b87f1ac5-cd00-4e72-8122-b5a60c4ada03";
        assertEquals(200, send(create(510, first, "coupon-first", "first@example.com"),
                create(511, second, "coupon-second", "second@example.com")).getStatusCode().value());

        var now = Instant.parse("2027-01-31T09:00:00Z");
        assertEquals(Instant.parse("2027-03-31T09:00:00Z"), CouponService.expiry(now, 2));
        assertEquals(Instant.parse("2028-02-29T09:00:00Z"),
                CouponService.expiry(Instant.parse("2028-01-31T09:00:00Z"), 1));
        assertEquals(Instant.parse("2029-02-28T09:00:00Z"),
                CouponService.expiry(Instant.parse("2028-02-29T09:00:00Z"), 12));
        assertEquals(Instant.parse("2028-07-31T09:00:00Z"), CouponService.expiry(now, 18));
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> CouponService.expiry(now, 0));
        var campaign = coupons.create("owner@example.com", "FIXTURE-18", "Sample grant", "subscriber", 18,
                now.plusSeconds(3600), 1, "Synthetic verification", now);

        try (var pool = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var start = new java.util.concurrent.CountDownLatch(1);
            java.util.concurrent.Callable<CouponService.Grant> claimA = () -> {
                start.await();
                try { return coupons.redeem(UUID.fromString(first), "fixture-18", now); }
                catch (org.springframework.web.server.ResponseStatusException denied) { return null; }
            };
            java.util.concurrent.Callable<CouponService.Grant> claimB = () -> {
                start.await();
                try { return coupons.redeem(UUID.fromString(second), "FIXTURE-18", now); }
                catch (org.springframework.web.server.ResponseStatusException denied) { return null; }
            };
            var a = pool.submit(claimA);
            var b = pool.submit(claimB);
            start.countDown();
            var one = a.get();
            var two = b.get();
            assertTrue((one == null) != (two == null));
            var winner = one != null ? one : two;
            UUID account = UUID.fromString(one != null ? first : second);
            assertEquals(winner, coupons.redeem(account, "FIXTURE-18", now));
            assertEquals(1, scalar("SELECT count(*) FROM iqra.coupon_redemptions WHERE campaign_id=?", campaign.id()));
            assertEquals(1, scalar("SELECT count(*) FROM iqra.entitlement_deliveries WHERE grant_id=? AND state='pending'", winner.id()));
        }
        var paused = coupons.setPaused("owner@example.com", campaign.id(), 2, true, "Synthetic pause");
        assertTrue(paused.paused());
        when(access.decode("coupon-owner")).thenReturn(Jwt.withTokenValue("coupon-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", "coupon-owner");
        headers.setContentType(MediaType.APPLICATION_JSON);
        var invalid = json.createObjectNode().put("code", "FRACTIONAL-FIXTURE").put("label", "Fractional")
                .put("planCode", "subscriber").put("durationMonths", 2.5).put("redemptionCap", 1)
                .put("claimBefore", Instant.now().plusSeconds(3600).toString()).put("reason", "Invalid fixture");
        assertEquals(400, http.postForEntity("/admin/coupons", new HttpEntity<>(invalid, headers), JsonNode.class)
                .getStatusCode().value());
        var campaigns = body(http.exchange("/admin/coupons", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertTrue(campaigns.path("items").isArray());
        assertFalse(campaigns.toString().contains("FIXTURE-18"));
        assertFalse(campaigns.toString().contains("code_digest"));
    }

    @Test
    void verifiedSandboxPaymentEffectsAreIdempotentAndCurrencyBound() throws Exception {
        String account = "b87f1ac5-cd00-4e72-8122-b5a60c4ada04";
        assertEquals(200, send(create(520, account, "payment-fixture", "payment@example.com")).getStatusCode().value());
        UUID order = UUID.randomUUID();
        UUID attempt = UUID.randomUUID();
        db.update("""
                INSERT INTO iqra.billing_orders(id, account_id, plan_code, environment, currency, amount_minor)
                VALUES (?, ?, 'subscriber', 'test', 'EGP', 4900)
                """, order, UUID.fromString(account));
        db.update("""
                INSERT INTO iqra.billing_attempts(id, order_id, provider, merchant, environment, provider_order_ref)
                VALUES (?, ?, 'sandbox', 'fixture-merchant', 'test', 'fixture-order')
                """, attempt, order);
        Instant now = Instant.now();
        byte[] digest = new byte[32];
        var capture = new VerifiedPaymentLedger.Event("sandbox", "fixture-merchant", "test", "event-capture",
                digest, order, attempt, "capture-effect", "capture", "EGP", 4900, now);
        assertTrue(payments.acceptTestEvent(capture));
        assertFalse(payments.acceptTestEvent(capture));
        assertFalse(payments.acceptTestEvent(new VerifiedPaymentLedger.Event("sandbox", "fixture-merchant", "test", "event-duplicate",
                digest, order, attempt, "capture-effect", "capture", "EGP", 4900, now)));
        var refund = new VerifiedPaymentLedger.Event("sandbox", "fixture-merchant", "test", "event-refund",
                digest, order, attempt, "refund-effect", "refund", "EGP", 1000, now);
        assertTrue(payments.acceptTestEvent(refund));
        assertFalse(payments.acceptTestEvent(refund));
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> payments.acceptTestEvent(
                new VerifiedPaymentLedger.Event("sandbox", "fixture-merchant", "test", "event-over-refund",
                        digest, order, attempt, "refund-too-large", "refund", "EGP", 4900, now)));
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> payments.acceptTestEvent(
                new VerifiedPaymentLedger.Event("sandbox", "fixture-merchant", "test", "event-currency",
                        digest, order, attempt, "wrong-currency", "refund", "USD", 100, now)));
        assertEquals(2, scalar("SELECT count(*) FROM iqra.billing_effects WHERE order_id=?", order));
        assertEquals(403, http.getForEntity("/admin/orders", JsonNode.class).getStatusCode().value());
        when(access.decode("payment-owner")).thenReturn(Jwt.withTokenValue("payment-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", "payment-owner");
        var listed = body(http.exchange("/admin/orders?orderId=" + order, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals("4900", listed.path("items").get(0).path("amountMinor").asText());
        var filtered = body(http.exchange("/admin/orders?orderId=" + order + "&status=partial_refund&page=1&includeTotal=true", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(1, filtered.path("total").asInt());
        assertEquals("partial_refund", filtered.path("items").get(0).path("status").asText());
        var scoped = body(http.exchange("/admin/orders?provider=sandbox&merchant=fixture-merchant&environment=test&providerRef=fixture-order",
                HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals(order.toString(), scoped.path("items").get(0).path("id").asText());
        assertEquals(400, http.exchange("/admin/orders?providerRef=fixture-order", HttpMethod.GET,
                new HttpEntity<>(headers), JsonNode.class).getStatusCode().value());
        var details = body(http.exchange("/admin/orders/" + order, HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class));
        assertEquals("fixture-order", details.path("attempts").get(0).path("providerOrderRef").asText());
        assertEquals(2, details.path("effects").size());
        assertFalse(details.toString().contains("payloadDigest"));
    }

    @Test
    void accountAccessRetriesTheSameRevisionAndAuditsOnlyOnce() throws Exception {
        String account = "b87f1ac5-cd00-4e72-8122-b5a60c4ada06";
        String rk = "e".repeat(22);
        assertEquals(200, send(create(540, account, rk, "access@example.com")).getStatusCode().value());
        when(access.decode("access-owner")).thenReturn(Jwt.withTokenValue("access-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Cf-Access-Jwt-Assertion", "access-owner");
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> failed = mock(java.net.http.HttpResponse.class);
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> applied = mock(java.net.http.HttpResponse.class);
        when(failed.statusCode()).thenReturn(503);
        when(applied.statusCode()).thenReturn(204);
        when(gateway.send(eq("PUT"), eq("/internal/readers/" + rk + "/access"), any(byte[].class))).thenReturn(failed, applied);
        String path = "/admin/customers/" + account + "/access";
        var change = json.createObjectNode().put("expectedRevision", 0).put("operationId", UUID.randomUUID().toString())
                .put("blocked", true).put("reason", "Synthetic review");
        var pending = http.exchange(path, HttpMethod.PUT, new HttpEntity<>(change, headers), JsonNode.class);
        assertEquals(202, pending.getStatusCode().value());
        assertFalse(body(pending).path("confirmed").asBoolean());
        var competing = change.deepCopy().put("operationId", UUID.randomUUID().toString()).put("blocked", false);
        assertEquals(409, http.exchange(path, HttpMethod.PUT, new HttpEntity<>(competing, headers), JsonNode.class).getStatusCode().value());
        var confirmed = body(http.exchange(path, HttpMethod.PUT, new HttpEntity<>(change, headers), JsonNode.class));
        assertTrue(confirmed.path("confirmed").asBoolean());
        assertTrue(confirmed.path("blocked").asBoolean());
        assertEquals(1, confirmed.path("revision").asInt());
        assertEquals(1, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='customer.access.request' AND target_id=?", account));
        assertEquals(confirmed, body(http.exchange(path, HttpMethod.PUT, new HttpEntity<>(change, headers), JsonNode.class)));
    }

    @Test
    void customerStateChangesSuspendWithDurationAndUnsuspendWithAudit() throws Exception {
        String account = "b87f1ac5-cd00-4e72-8122-b5a60c4ada07";
        String rk = "f".repeat(22);
        assertEquals(200, send(create(550, account, rk, "state@example.com")).getStatusCode().value());
        when(access.decode("state-owner")).thenReturn(Jwt.withTokenValue("state-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Cf-Access-Jwt-Assertion", "state-owner");
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> applied = mock(java.net.http.HttpResponse.class);
        when(applied.statusCode()).thenReturn(204);
        when(gateway.send(eq("POST"), eq("/internal/readers/" + rk + "/state"), any(byte[].class))).thenReturn(applied);

        String path = "/admin/customers/" + account + "/state";
        var suspendBody = json.createObjectNode().put("state", "suspended").put("durationHours", 72).put("reason", "Manual pause");
        var suspended = body(http.exchange(path, HttpMethod.POST, new HttpEntity<>(suspendBody, headers), JsonNode.class));
        assertEquals("suspended", suspended.path("state").asText());
        assertTrue(suspended.path("until").asLong() > Instant.now().toEpochMilli());
        assertEquals("suspended", db.queryForObject("SELECT state FROM iqra.accounts WHERE id=?", String.class, UUID.fromString(account)));

        var activateBody = json.createObjectNode().put("state", "active").put("reason", "Issue resolved");
        var active = body(http.exchange(path, HttpMethod.POST, new HttpEntity<>(activateBody, headers), JsonNode.class));
        assertEquals("active", active.path("state").asText());
        assertTrue(active.path("until").isNull());
        assertEquals("active", db.queryForObject("SELECT state FROM iqra.accounts WHERE id=?", String.class, UUID.fromString(account)));
        assertEquals(2, scalar("SELECT count(*) FROM iqra.audit_log WHERE action='customer.state.change' AND target_id=?", account));
    }

    @Test
    void usageReportAllowsTodayAndIncludesUnsettledLiveThresholdEvents() throws Exception {
        String account = "b87f1ac5-cd00-4e72-8122-b5a60c4ada08";
        String rk = "g".repeat(22);
        LocalDate today = LocalDate.now(ZoneOffset.UTC);
        long nowMs = today.atStartOfDay(ZoneOffset.UTC).plusMinutes(5).toInstant().toEpochMilli();
        var hit = event(561, "limit.hit", account, rk).put("at", nowMs)
                .put("limit", "drive.unitsPerDay").put("window", "day")
                .put("value", 25200).put("limitValue", 25000).put("op", "shard.read");
        assertEquals(200, send(create(560, account, rk, "today@example.com"), hit).getStatusCode().value());

        try (var connection = owner(); var statement = connection.createStatement()) {
            statement.execute("UPDATE iqra.admin_report_snapshots SET generated_at=CURRENT_TIMESTAMP-INTERVAL '2 minutes'");
        }
        when(access.decode("today-owner")).thenReturn(Jwt.withTokenValue("today-owner").header("alg", "RS256")
                .claim("email", "owner@example.com").build());
        var headers = new HttpHeaders();
        headers.set("Cf-Access-Jwt-Assertion", "today-owner");
        String path = "/admin/reports/usage?from=" + today + "&through=" + today;
        var report = body(http.exchange(path, HttpMethod.POST, new HttpEntity<>(headers), JsonNode.class));
        var thresholds = report.path("metrics").path("settledThresholds");
        int seen25 = 0;
        int seen90 = 0;
        for (var row : thresholds) {
            if ("drive.unitsPerDay".equals(row.path("limitKey").asText())) {
                int pct = row.path("threshold").asInt();
                if (pct == 25) {
                    assertEquals(1, row.path("observedAccounts").asInt());
                    assertEquals(1, row.path("reachedAccounts").asInt());
                    seen25++;
                } else if (pct == 90) {
                    assertEquals(1, row.path("observedAccounts").asInt());
                    assertEquals(1, row.path("reachedAccounts").asInt());
                    seen90++;
                }
            }
        }
        assertEquals(1, seen25);
        assertEquals(1, seen90);
    }

    @Test
    void readerCouponRedemptionRetriesDurableDeliveryWithoutASecondGrant() throws Exception {
        String account = "b87f1ac5-cd00-4e72-8122-b5a60c4ada05";
        String rk = "c".repeat(22);
        assertEquals(200, send(create(530, account, rk, "claim@example.com")).getStatusCode().value());
        var campaign = coupons.create("owner@example.com", "READER-FIXTURE-5", "Reader coupon", "subscriber", 5,
                Instant.now().plusSeconds(3600), 2, "Synthetic verification", Instant.now());
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> failed = mock(java.net.http.HttpResponse.class);
        @SuppressWarnings("unchecked")
        java.net.http.HttpResponse<byte[]> applied = mock(java.net.http.HttpResponse.class);
        when(failed.statusCode()).thenReturn(503);
        when(applied.statusCode()).thenReturn(204);
        when(gateway.send(eq("PUT"), eq("/internal/readers/" + rk + "/entitlement"), any(byte[].class)))
                .thenReturn(failed, applied);
        var code = json.createObjectNode().put("code", "READER-FIXTURE-5");
        assertEquals(409, support("redeem-coupon", account, "d".repeat(22), code).getStatusCode().value());
        var pending = body(support("redeem-coupon", account, rk, code));
        assertEquals("pending", pending.path("status").asText());
        var grant = UUID.fromString(pending.path("grantId").asText());
        db.update("UPDATE iqra.entitlement_deliveries SET next_attempt_at=CURRENT_TIMESTAMP WHERE grant_id=?", grant);
        var confirmed = body(support("redeem-coupon", account, rk, code));
        assertEquals("applied", confirmed.path("status").asText());
        assertEquals(pending.path("grantId"), confirmed.path("grantId"));
        assertEquals("subscriber", db.queryForObject("SELECT plan_code FROM iqra.confirmed_coupon_access WHERE account_id=?", String.class, UUID.fromString(account)));
        assertEquals(1, scalar("SELECT count(*) FROM iqra.coupon_redemptions WHERE campaign_id=?", campaign.id()));
        var command = org.mockito.ArgumentCaptor.forClass(byte[].class);
        org.mockito.Mockito.verify(gateway, org.mockito.Mockito.times(2)).send(eq("PUT"), eq("/internal/readers/" + rk + "/entitlement"), command.capture());
        assertEquals(json.readTree(command.getAllValues().get(0)), json.readTree(command.getAllValues().get(1)));
        assertEquals(account, json.readTree(command.getValue()).path("accountId").asText());
        assertEquals(1, json.readTree(command.getValue()).path("revision").asInt());
    }

    private ObjectNode event(int number, String type, String account, String rk) {
        return json.createObjectNode().put("id", "01KBVTHY" + String.format("%018d", number)).put("v", 1)
                .put("at", Instant.now().toEpochMilli()).put("rk", rk).put("accountId", account).put("kind", type);
    }

    private ObjectNode create(int number, String account, String rk, String email) {
        return event(number, "account.created", account, rk).put("email", email)
                .put("createdAt", Instant.now().toEpochMilli()).put("plan", "free")
                .put("installHash", "fixture").putNull("netHash");
    }

    private ObjectNode daily(int number, String account, String rk) {
        var d = event(number, "usage.daily", account, rk).put("schemaVersion", 1).put("plan", "free")
                .put("day", LocalDate.now(ZoneOffset.UTC).toString());
        for (String name : new String[] {"syncChecks", "syncWrites", "syncReads", "syncConflicts", "otherRequests",
                "driveUnits", "downCount", "downBytes", "restoreBytes", "upCount", "upBytes", "calendarCalls", "shardBytesUp"}) {
            d.put(name, 1);
        }
        d.putObject("marks");
        d.putObject("limitHits");
        return d;
    }

    private ResponseEntity<JsonNode> send(JsonNode... entries) throws Exception {
        var envelope = json.createObjectNode();
        var batch = envelope.putArray("messages");
        for (var entry : entries) batch.add(entry);
        byte[] bytes = json.writeValueAsBytes(envelope);
        var headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Iqra-Key-Id", "v1");
        headers.set("Iqra-Signature", signatures.sign("v1", "POST", INGEST, bytes, Instant.now()));
        return http.exchange(INGEST, HttpMethod.POST, new HttpEntity<>(bytes, headers), JsonNode.class);
    }

    private static JsonNode body(ResponseEntity<JsonNode> response) {
        assertNotNull(response.getBody());
        return response.getBody();
    }

    private int scalar(String query, Object... values) {
        return db.queryForObject(query, Integer.class, values);
    }
}
