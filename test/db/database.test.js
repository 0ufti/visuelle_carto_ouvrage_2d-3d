import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { applyMigrations, backupDatabaseFile, openDatabase } from "../../server/db/database.js";
import { MIGRATIONS, LOCAL_COMPANY_ID } from "../../server/db/migrations.js";

const NOW = "2024-01-01T00:00:00.000Z";
const user_version_of = (database) => database.prepare("PRAGMA user_version").get().user_version;
const table_names_of = (database) => database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((row) => row.name);

const temp_directories = [];
function makeTempDirectory() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "carto-test-"));
    temp_directories.push(directory);
    return directory;
}
afterEach(() => {
    while (temp_directories.length > 0) {
        fs.rmSync(temp_directories.pop(), { recursive: true, force: true });
    }
});

describe("applyMigrations", () => {
    it("creates every table, seeds the local company and sets user_version", () => {
        const database = new DatabaseSync(":memory:");
        const applied = applyMigrations(database, MIGRATIONS, NOW);
        const latest = MIGRATIONS[MIGRATIONS.length - 1].version;
        assert.deepEqual(applied, MIGRATIONS.map((migration) => migration.version));
        assert.equal(user_version_of(database), latest);
        assert.deepEqual(table_names_of(database), ["categories", "companies", "layers", "models", "points", "projects"]);
        assert.deepEqual(
            { ...database.prepare("SELECT id, name, created_at FROM companies").get() },
            { id: LOCAL_COMPANY_ID, name: "Local", created_at: NOW }
        );
        database.close();
    });

    it("is idempotent: a second run applies nothing and keeps the data", () => {
        const database = new DatabaseSync(":memory:");
        applyMigrations(database, MIGRATIONS, NOW);
        assert.deepEqual(applyMigrations(database, MIGRATIONS, "2030-01-01T00:00:00.000Z"), []);
        assert.equal(database.prepare("SELECT COUNT(*) AS n FROM companies").get().n, 1);
        assert.equal(database.prepare("SELECT created_at FROM companies").get().created_at, NOW);
        database.close();
    });

    it("refuses a database newer than the code and leaves it untouched", () => {
        const database = new DatabaseSync(":memory:");
        applyMigrations(database, MIGRATIONS, NOW);
        database.exec("PRAGMA user_version = 999");
        assert.throws(() => applyMigrations(database, MIGRATIONS, NOW), /schema version 999/);
        assert.equal(user_version_of(database), 999);
        database.close();
    });

    it("refuses a non-empty-version database when the code has no migrations", () => {
        const database = new DatabaseSync(":memory:");
        database.exec("PRAGMA user_version = 1");
        assert.throws(() => applyMigrations(database, [], NOW), /newer version/);
        database.close();
    });

    it("applies nothing for an empty list on a fresh database", () => {
        const database = new DatabaseSync(":memory:");
        assert.deepEqual(applyMigrations(database, [], NOW), []);
        assert.equal(user_version_of(database), 0);
        database.close();
    });

    it("rolls back a failing migration and keeps earlier ones", () => {
        const database = new DatabaseSync(":memory:");
        const migrations = [
            { version: 1, name: "ok", sql: "CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT, created_at TEXT);" },
            { version: 2, name: "broken", sql: "CREATE TABLE half_done (id INTEGER); INSERT INTO nonexistent VALUES (1);" },
        ];
        assert.throws(() => applyMigrations(database, migrations, NOW), (error) =>
            /Migration 2 \("broken"\) failed and was rolled back/.test(error.message) && error.cause instanceof Error);
        assert.equal(user_version_of(database), 1);
        assert.deepEqual(table_names_of(database), ["companies"]);
        // The connection is usable afterwards (no dangling transaction).
        database.exec("BEGIN");
        database.exec("COMMIT");
        database.close();
    });

    it("rolls back migration 1 entirely when its SQL fails", () => {
        const database = new DatabaseSync(":memory:");
        assert.throws(() => applyMigrations(database, [{ version: 1, name: "bad", sql: "CREATE TABLE t (a); SYNTAX ERROR;" }], NOW), /Migration 1/);
        assert.equal(user_version_of(database), 0);
        assert.deepEqual(table_names_of(database), []);
        database.close();
    });

    it("resumes from the current version", () => {
        const database = new DatabaseSync(":memory:");
        const migrations = [
            { version: 1, name: "one", sql: "CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT, created_at TEXT);" },
            { version: 3, name: "three", sql: "CREATE TABLE extra (id INTEGER);" },
        ];
        assert.deepEqual(applyMigrations(database, migrations.slice(0, 1), NOW), [1]);
        assert.deepEqual(applyMigrations(database, migrations, NOW), [3]);
        assert.equal(user_version_of(database), 3);
        database.close();
    });

    it("refuses non-increasing versions before touching the database", () => {
        for (const versions of [[1, 1], [2, 1], [1, 2, 2]]) {
            const database = new DatabaseSync(":memory:");
            const migrations = versions.map((version) => ({ version, name: `m${version}`, sql: "CREATE TABLE IF NOT EXISTS t (a);" }));
            assert.throws(() => applyMigrations(database, migrations, NOW), /strictly increasing/);
            assert.equal(user_version_of(database), 0);
            assert.deepEqual(table_names_of(database), []);
            database.close();
        }
    });

    it("shipped migrations are strictly increasing", () => {
        for (let i = 1; i < MIGRATIONS.length; i++) {
            assert.ok(MIGRATIONS[i].version > MIGRATIONS[i - 1].version);
        }
    });
});

describe("openDatabase", () => {
    it("creates the directory and enables foreign keys on a file database", () => {
        const directory = makeTempDirectory();
        const database_path = path.join(directory, "nested", "app.sqlite");
        const database = openDatabase(database_path);
        assert.equal(database.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
        assert.equal(user_version_of(database), MIGRATIONS[MIGRATIONS.length - 1].version);
        database.close();
        assert.ok(fs.existsSync(database_path));
    });

    it("works on :memory:", () => {
        const database = openDatabase(":memory:");
        assert.ok(table_names_of(database).includes("points"));
        database.close();
    });
});

describe("backupDatabaseFile", () => {
    const list = (directory) => fs.readdirSync(directory).sort();

    it("returns null and creates nothing when there is no database", () => {
        const directory = makeTempDirectory();
        const backups = path.join(directory, "backups");
        assert.equal(backupDatabaseFile(path.join(directory, "missing.sqlite"), backups, new Date(), 3), null);
        assert.equal(fs.existsSync(backups), false);
    });

    it("writes a readable copy named from the timestamp without colons", () => {
        const directory = makeTempDirectory();
        const database_path = path.join(directory, "app.sqlite");
        const database = openDatabase(database_path);
        database.close();
        const backups = path.join(directory, "backups");
        const backup_path = backupDatabaseFile(database_path, backups, new Date("2024-05-06T07:08:09.123Z"), 3);
        assert.equal(path.basename(backup_path), "carto-2024-05-06T07-08-09-123Z.sqlite");
        const copy = new DatabaseSync(backup_path, { readOnly: true });
        assert.equal(user_version_of(copy), MIGRATIONS[MIGRATIONS.length - 1].version);
        assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM companies").get().n, 1);
        copy.close();
    });

    it("keeps only the N most recent copies", () => {
        const directory = makeTempDirectory();
        const database_path = path.join(directory, "app.sqlite");
        openDatabase(database_path).close();
        const backups = path.join(directory, "backups");
        for (let day = 1; day <= 5; day++) {
            backupDatabaseFile(database_path, backups, new Date(Date.UTC(2024, 0, day)), 2);
        }
        assert.deepEqual(list(backups), ["carto-2024-01-04T00-00-00-000Z.sqlite", "carto-2024-01-05T00-00-00-000Z.sqlite"]);
    });

    it("does not delete unrelated files", () => {
        const directory = makeTempDirectory();
        const database_path = path.join(directory, "app.sqlite");
        openDatabase(database_path).close();
        const backups = path.join(directory, "backups");
        fs.mkdirSync(backups);
        fs.writeFileSync(path.join(backups, "notes.txt"), "keep");
        fs.writeFileSync(path.join(backups, "other.sqlite"), "keep");
        backupDatabaseFile(database_path, backups, new Date(Date.UTC(2024, 0, 1)), 1);
        backupDatabaseFile(database_path, backups, new Date(Date.UTC(2024, 0, 2)), 1);
        assert.deepEqual(list(backups), ["carto-2024-01-02T00-00-00-000Z.sqlite", "notes.txt", "other.sqlite"]);
    });

    for (const invalid_count of [0, -1, 1.5, Number.NaN]) {
        it(`refuses copies_to_keep ${invalid_count} without creating a backup`, () => {
            const directory = makeTempDirectory();
            const database_path = path.join(directory, "app.sqlite");
            openDatabase(database_path).close();
            const backups = path.join(directory, "backups");
            assert.throws(
                () => backupDatabaseFile(database_path, backups, new Date(Date.UTC(2024, 0, 1)), invalid_count),
                /copies_to_keep must be a positive integer/
            );
            assert.equal(fs.existsSync(backups), false);
        });
    }

    it("does not delete anything when fewer copies than the limit exist", () => {
        const directory = makeTempDirectory();
        const database_path = path.join(directory, "app.sqlite");
        openDatabase(database_path).close();
        const backups = path.join(directory, "backups");
        backupDatabaseFile(database_path, backups, new Date(Date.UTC(2024, 0, 1)), 5);
        backupDatabaseFile(database_path, backups, new Date(Date.UTC(2024, 0, 2)), 5);
        assert.equal(list(backups).length, 2);
    });
});
