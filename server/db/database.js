/**
 * The single module that opens the application database (node:sqlite) and
 * applies migrations. Everything else receives the DatabaseSync handle.
 *
 * node:sqlite was chosen over better-sqlite3 so Windows installs need no
 * native compilation.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MIGRATIONS, LOCAL_COMPANY_ID } from "./migrations.js";

/**
 * Apply every migration whose version is above the database's user_version.
 *
 * @param {DatabaseSync} database — open database handle
 * @param {Array<{version: number, name: string, sql: string}>} migrations — ordered migrations
 * @param {string} now_iso — timestamp written into seed rows (ISO 8601)
 * @returns {number[]} versions that were applied, in order
 * @throws {Error} when the migration list is not strictly increasing, the
 *   database is newer than the code, or a migration fails (that migration is rolled back)
 */
export function applyMigrations(database, migrations, now_iso) {
    for (let i = 1; i < migrations.length; i++) {
        if (migrations[i].version <= migrations[i - 1].version) {
            throw new Error(`Migration versions must be strictly increasing (found ${migrations[i].version} after ${migrations[i - 1].version}).`);
        }
    }

    const current_version = database.prepare("PRAGMA user_version").get().user_version;
    const latest_known_version = migrations.length > 0 ? migrations[migrations.length - 1].version : 0;
    if (current_version > latest_known_version) {
        throw new Error(
            `The database is at schema version ${current_version} but this code only knows up to ${latest_known_version}. ` +
            "It was probably written by a newer version of the app: update the app instead of downgrading the data."
        );
    }

    const applied_versions = [];
    for (const migration of migrations) {
        if (migration.version <= current_version) {
            continue;
        }
        database.exec("BEGIN IMMEDIATE");
        try {
            database.exec(migration.sql);
            if (migration.version === 1) {
                database.prepare("INSERT INTO companies (id, name, created_at) VALUES (?, ?, ?)")
                    .run(LOCAL_COMPANY_ID, "Local", now_iso);
            }
            // PRAGMA does not accept bound parameters; the value is an integer from code.
            database.exec(`PRAGMA user_version = ${Number(migration.version)}`);
            database.exec("COMMIT");
        } catch (error) {
            database.exec("ROLLBACK");
            throw new Error(`Migration ${migration.version} ("${migration.name}") failed and was rolled back: ${error.message}`, { cause: error });
        }
        applied_versions.push(migration.version);
    }
    return applied_versions;
}

/**
 * Open (creating if needed) the database file, configure it and migrate it.
 *
 * @param {string} database_path — path of the SQLite file, or ":memory:" for tests
 * @returns {DatabaseSync} ready-to-use handle
 * @throws {Error} when the directory cannot be created or a migration fails
 */
export function openDatabase(database_path) {
    if (database_path !== ":memory:") {
        fs.mkdirSync(path.dirname(database_path), { recursive: true });
    }
    const database = new DatabaseSync(database_path);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA busy_timeout = 5000");
    database.exec("PRAGMA foreign_keys = ON");
    applyMigrations(database, MIGRATIONS, new Date().toISOString());
    return database;
}

/**
 * Copy the database file into the backups directory before the app touches it,
 * keeping the most recent copies only. A no-op when no database exists yet.
 *
 * @param {string} database_path — path of the live SQLite file
 * @param {string} backups_directory — directory receiving the copies
 * @param {Date} now — current time, used in the backup file name
 * @param {number} copies_to_keep — how many backups to retain (oldest are deleted)
 * @returns {string|null} path of the new backup, or null when there was nothing to back up
 * @throws {Error} when copies_to_keep is not a positive integer (0 would delete the new backup at once)
 */
export function backupDatabaseFile(database_path, backups_directory, now, copies_to_keep) {
    if (!Number.isInteger(copies_to_keep) || copies_to_keep < 1) {
        throw new Error(`copies_to_keep must be a positive integer (got ${copies_to_keep}).`);
    }
    if (!fs.existsSync(database_path)) {
        return null;
    }
    fs.mkdirSync(backups_directory, { recursive: true });
    // Colons are not allowed in Windows file names.
    const timestamp = now.toISOString().replace(/[:.]/g, "-");
    const backup_path = path.join(backups_directory, `carto-${timestamp}.sqlite`);

    // VACUUM INTO yields a consistent copy even with a pending WAL file,
    // which a plain file copy would miss.
    const source = new DatabaseSync(database_path, { readOnly: true });
    try {
        source.prepare("VACUUM INTO ?").run(backup_path);
    } finally {
        source.close();
    }

    const existing_backups = fs.readdirSync(backups_directory)
        .filter((file_name) => /^carto-.*\.sqlite$/.test(file_name))
        .sort();
    for (const old_file of existing_backups.slice(0, Math.max(0, existing_backups.length - copies_to_keep))) {
        fs.rmSync(path.join(backups_directory, old_file));
    }
    return backup_path;
}
