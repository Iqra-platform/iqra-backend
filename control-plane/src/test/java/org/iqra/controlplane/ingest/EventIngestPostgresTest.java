package org.iqra.controlplane.ingest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.sql.Connection;
import java.sql.DriverManager;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.UUID;
import liquibase.Contexts;
import liquibase.LabelExpression;
import liquibase.Liquibase;
import liquibase.database.core.PostgresDatabase;
import liquibase.database.jvm.JdbcConnection;
import liquibase.resource.ClassLoaderResourceAccessor;
import org.iqra.controlplane.security.ServiceSignatures;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

@Testcontainers(disabledWithoutDocker = true)
@ActiveProfiles("service")
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class EventIngestPostgresTest {
    private static final String KEY = Base64.getUrlEncoder().encodeToString(new byte[32]);
    private static final String INGEST = "/internal/ingest";
    private static final String LOGIN = "fixture_service";
    private static final String PASSWORD = "fixture-service-password";

    @Container
    static final PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:16-alpine");

    @Autowired TestRestTemplate http;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @Autowired ServiceSignatures signatures;

    @DynamicPropertySource
    static void settings(DynamicPropertyRegistry settings) {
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
