package org.iqra.controlplane;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.time.LocalDate;
import java.util.Locale;
import java.util.Map;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.jdbc.core.JdbcOperations;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.AbstractDataSource;
import liquibase.Contexts;
import liquibase.LabelExpression;
import liquibase.Liquibase;
import liquibase.database.core.PostgresDatabase;
import liquibase.database.jvm.JdbcConnection;
import liquibase.resource.ClassLoaderResourceAccessor;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@Testcontainers(disabledWithoutDocker = true)
class PostgresHarnessTest {
    private static final String ROOT = "db/changelog/";
    private static final String MASTER = ROOT + "db.changelog-master.yaml";
    private static final String OWNER = "iqra_migrator";
    private static final String APP = "iqra_app";

    @Container
    static final PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:16-alpine");

    @BeforeAll
    static void migrate() throws Exception {
        try (var admin = changelog(ROOT + "bootstrap.sql", connect(null), "public", "public")) {
            admin.update(new Contexts(), new LabelExpression());
        }
        try (var schema = changelog(MASTER, connect(OWNER), "iqra", "iqra_migrations")) {
            schema.update(new Contexts(), new LabelExpression());
        }
    }

    @Test
    void installsAllTablesAndRerunsWithoutAddingChangesets() throws Exception {
        try (var connection = connect(OWNER)) {
            int before = integer(connection, "SELECT count(*) FROM iqra_migrations.databasechangelog");
            assertTrue(before >= 5);
            assertEquals(43, integer(connection, """
                    SELECT count(*) FROM pg_tables
                    WHERE schemaname = 'iqra'
                        AND tablename !~ '^reader_usage_daily_[0-9]{4}_[0-9]{2}$'
                    """));
            assertEquals(2, integer(connection, "SELECT count(*) FROM iqra.plans WHERE code IN ('free', 'subscriber')"));
        }
        try (var schema = changelog(MASTER, connect(OWNER), "iqra", "iqra_migrations")) {
            assertTrue(schema.listUnrunChangeSets(new Contexts(), new LabelExpression()).isEmpty());
            schema.update(new Contexts(), new LabelExpression());
            assertTrue(schema.listUnrunChangeSets(new Contexts(), new LabelExpression()).isEmpty());
        }

        var dump = postgres.execInContainer(
                "pg_dump", "--username", postgres.getUsername(), "--dbname", postgres.getDatabaseName(),
                "--schema-only", "--schema=iqra", "--schema=iqra_migrations");
        assertEquals(0, dump.getExitCode(), dump.getStderr());
        assertTrue(dump.getStdout().contains("CREATE TABLE iqra.audit_log"));
        var report = Path.of("build/reports/db/postgres-schema.sql");
        Files.createDirectories(report.getParent());
        Files.writeString(report, dump.getStdout());
    }

    @Test
    void readinessRequiresTheRuntimeRoleOnTheMigratedDatabase() {
        assertEquals(200, healthAs(APP).ready().getStatusCode().value());
        assertEquals(503, healthAs(OWNER).ready().getStatusCode().value());
    }

    private static HealthController healthAs(String role) {
        var jdbc = new JdbcTemplate(new AbstractDataSource() {
            @Override
            public Connection getConnection() throws SQLException {
                return connect(role);
            }

            @Override
            public Connection getConnection(String username, String password) throws SQLException {
                return getConnection();
            }
        });
        return new HealthController(new StaticListableBeanFactory(Map.of("jdbc", jdbc)).getBeanProvider(JdbcOperations.class));
    }

    @Test
    void routesWritesAtTheMonthBoundaryAndEnforcesGlobalEventIds() throws Exception {
        try (var migrator = connect(OWNER); var writer = connect(APP)) {
            assertEquals(5, integer(migrator, """
                    SELECT count(*) FROM pg_inherits
                    WHERE inhparent = 'iqra.reader_usage_daily'::regclass
                        AND inhrelid::regclass::text IN (
                            SELECT 'iqra.reader_usage_daily_' || to_char(
                                date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
                                    + n * interval '1 month', 'YYYY_MM'
                            ) FROM generate_series(-3, 1) AS g(n)
                        )
                    """));
            LocalDate month = LocalDate.parse(scalar(migrator, """
                    SELECT date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
                    """));
            LocalDate endOfMonth = month.plusMonths(1).minusDays(1);
            LocalDate firstOfNext = endOfMonth.plusDays(1);
            LocalDate future = month.plusMonths(3);
            // Exercise provisioning beyond the seeded window and rerun the helper for the same month.
            execute(migrator, "SELECT iqra.ensure_reader_usage_daily_partition(DATE '" + future + "')");
            execute(migrator, "SELECT iqra.ensure_reader_usage_daily_partition(DATE '" + future.plusDays(5) + "')");
            String reader = "02ba2782-a3e9-4603-bf4d-c4ced1c392cd";
            String first = "01KBVTHY000000000000000001";
            String second = "01KBVTHY000000000000000002";
            String third = "01KBVTHY000000000000000003";
            execute(writer, "INSERT INTO iqra.accounts (id, rk) VALUES ('" + reader + "', 'partition-reader')");

            writeUsage(writer, first, reader, endOfMonth);
            writeUsage(writer, second, reader, firstOfNext);
            writeUsage(writer, third, reader, future);
            assertEquals(partition(endOfMonth), readPartition(writer, first));
            assertEquals(partition(firstOfNext), readPartition(writer, second));
            assertEquals(partition(future), readPartition(writer, third));

            fails("23505", () -> writeUsage(writer, first, reader, firstOfNext));
            fails("23503", () -> execute(writer, usage(first, reader, future.plusDays(1), 0)));
            fails("23514", () -> {
                execute(writer, claim("01KBVTHY000000000000000004", reader, future.plusDays(1)));
                execute(writer, usage("01KBVTHY000000000000000004", reader, future.plusDays(1), -1));
            });
        }
    }

    @Test
    void preservesAuditHistoryAndRestrictsAppPrivileges() throws Exception {
        try (var writer = connect(APP); var migrator = connect(OWNER)) {
            assertEquals("false", scalar(writer, "SELECT pg_has_role(current_user, 'iqra_migrator', 'MEMBER')::text"));
            execute(writer, """
                    INSERT INTO iqra.audit_log (id, actor, action, target_type, target_id, reason)
                    VALUES ('b407fb9d-b129-4495-9a52-6311e3347125', 'admin@example.test', 'state', 'reader', 'example', 'Verification')
                    """);
            assertEquals("Verification", scalar(writer, "SELECT reason FROM iqra.audit_log"));
            fails("42501", () -> execute(writer, "UPDATE iqra.audit_log SET reason = 'changed'"));
            fails("42501", () -> execute(writer, "DELETE FROM iqra.audit_log"));
            fails("42501", () -> execute(writer, "TRUNCATE iqra.audit_log"));
            fails("42501", () -> execute(writer, "CREATE TABLE iqra.unexpected (id integer)"));
            fails("42501", () -> execute(writer, "SELECT * FROM iqra_migrations.databasechangelog"));
            fails("42501", () -> execute(writer, "SELECT iqra.ensure_reader_usage_daily_partition(CURRENT_DATE)"));
            fails("42501", () -> execute(writer, "INSERT INTO iqra.admin_users (email, role) VALUES ('admin@example.test', 'owner')"));
            fails("23514", () -> execute(writer, "SELECT iqra.admin_invite_staff('admin@example.test', 'owner')"));
            assertEquals(1, integer(migrator, "SELECT count(*) FROM iqra.audit_log"));
        }
    }

    @Test
    void enforcesDomainConstraintsAndCascadesReaderUsage() throws Exception {
        try (var writer = connect(APP); var owner = connect(OWNER)) {
            String reader = "4f902959-d803-4b30-803c-65d60c1ef2c0";
            String account = "'" + reader + "'";
            LocalDate today = LocalDate.parse(scalar(owner, "SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date"));
            execute(writer, "INSERT INTO iqra.accounts (id, rk, email) VALUES (" + account + ", 'constraints-reader', 'reader@example.test')");
            fails("23503", () -> execute(writer, "UPDATE iqra.accounts SET plan_code = 'missing' WHERE id = " + account));
            fails("23514", () -> execute(writer, "UPDATE iqra.accounts SET deleted_at = CURRENT_TIMESTAMP WHERE id = " + account));
            fails("23514", () -> execute(writer, "UPDATE iqra.accounts SET state = 'invalid' WHERE id = " + account));
            fails("23514", () -> execute(writer, """
                    INSERT INTO iqra.governor_daily(day, shard, drive_units, egress_bytes, peak_units_per_min, defer_minutes, essential_minutes)
                    VALUES (CURRENT_DATE, 16, 0, 0, 0, 0, 0)
                    """));
            fails("23514", () -> execute(writer, "INSERT INTO iqra.reader_usage_monthly (account_id, month, plan_code, active_days) VALUES ("
                    + account + ", DATE '2026-12-02', 'free', 1)"));
            String event = "01KBVTHY000000000000000005";
            writeUsage(writer, event, reader, today);
            execute(writer, "UPDATE iqra.accounts SET email = NULL, deleted_at = CURRENT_TIMESTAMP WHERE id = " + account);
            assertEquals(1, integer(writer, "SELECT count(*) FROM iqra.accounts WHERE id = " + account + " AND email IS NULL"));
            // Hard-delete only the synthetic fixture to verify database-side referential cleanup.
            execute(owner, "DELETE FROM iqra.accounts WHERE id = " + account);
            assertEquals(0, integer(owner, "SELECT count(*) FROM iqra.reader_usage_daily WHERE account_id = " + account));
            assertEquals(0, integer(owner, "SELECT count(*) FROM iqra.reader_usage_daily_event_ids WHERE account_id = " + account));
        }
    }

    private static Connection connect(String role) throws SQLException {
        var connection = DriverManager.getConnection(postgres.getJdbcUrl(), postgres.getUsername(), postgres.getPassword());
        if (role != null) {
            try {
                execute(connection, "SET ROLE " + role);
            } catch (SQLException e) {
                connection.close();
                throw e;
            }
        }
        return connection;
    }

    private static Liquibase changelog(String file, Connection connection, String schema, String history) {
        var database = new PostgresDatabase();
        database.setConnection(new JdbcConnection(connection));
        database.setDefaultSchemaName(schema);
        database.setLiquibaseSchemaName(history);
        return new Liquibase(file, new ClassLoaderResourceAccessor(), database);
    }

    private static void execute(Connection connection, String sql) throws SQLException {
        try (var statement = connection.createStatement()) {
            statement.execute(sql);
        }
    }

    private static String scalar(Connection connection, String sql) throws SQLException {
        try (var statement = connection.createStatement(); var rows = statement.executeQuery(sql)) {
            assertTrue(rows.next());
            return rows.getString(1);
        }
    }

    private static int integer(Connection connection, String sql) throws SQLException {
        return Integer.parseInt(scalar(connection, sql));
    }

    @FunctionalInterface
    private interface SqlOperation {
        void execute() throws SQLException;
    }

    private static void fails(String state, SqlOperation operation) {
        var error = assertThrows(SQLException.class, operation::execute);
        assertEquals(state, error.getSQLState(), error::getMessage);
    }

    private static String claim(String event, String reader, LocalDate day) {
        return "INSERT INTO iqra.reader_usage_daily_event_ids (event_id, account_id, day) VALUES ('"
                + event + "', '" + reader + "', DATE '" + day + "')";
    }

    private static String usage(String event, String reader, LocalDate day, int writes) {
        return "INSERT INTO iqra.reader_usage_daily (event_id, account_id, day, plan_code, sync_writes) VALUES ('"
                + event + "', '" + reader + "', DATE '" + day + "', 'free', " + writes + ")";
    }

    private static void writeUsage(Connection writer, String event, String reader, LocalDate day) throws SQLException {
        writer.setAutoCommit(false);
        try {
            execute(writer, claim(event, reader, day));
            execute(writer, usage(event, reader, day, 1));
            writer.commit();
        } catch (SQLException e) {
            writer.rollback();
            throw e;
        } finally {
            writer.setAutoCommit(true);
        }
    }

    private static String partition(LocalDate day) {
        return String.format(Locale.ROOT, "iqra.reader_usage_daily_%04d_%02d", day.getYear(), day.getMonthValue());
    }

    private static String readPartition(Connection connection, String event) throws SQLException {
        return scalar(connection, "SELECT tableoid::regclass::text FROM iqra.reader_usage_daily WHERE event_id = '" + event + "'");
    }
}
