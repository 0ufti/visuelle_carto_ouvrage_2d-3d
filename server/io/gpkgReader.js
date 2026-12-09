/**
 * Read point layers from an uploaded GeoPackage.
 *
 * An uploaded .gpkg is an SQLite database written by someone else, so it is
 * opened read-only with untrusted schema features disabled (triggers and
 * views cannot call functions with side effects), extensions stay disabled
 * (node:sqlite default), and table names read from gpkg_contents are only
 * used after checking they exist, then quoted.
 */

import { DatabaseSync } from "node:sqlite";

import { FileTooLargeError, UnsupportedFileError } from "../errors.js";
import { normalizeCrsCode } from "../logic/crs.js";
import { MAX_IMPORT_COLUMNS, MAX_IMPORT_ROWS } from "../logic/excelMapping.js";
import { quoteSqlIdentifier } from "../logic/exportSanitize.js";
import { decodeGpkgPoint } from "../logic/gpkgGeometry.js";

/**
 * Open a GeoPackage read-only and check it has the core tables.
 *
 * @param {string} file_path — path of the uploaded file (already identified as SQLite)
 * @returns {DatabaseSync} handle; the caller must close it
 * @throws {UnsupportedFileError} when it is not a GeoPackage
 */
export function openGeoPackage(file_path) {
    let database;
    try {
        database = new DatabaseSync(file_path, { readOnly: true });
        database.exec("PRAGMA trusted_schema = OFF");
        const has_contents = database.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gpkg_contents'").get();
        if (!has_contents) {
            throw new UnsupportedFileError("This SQLite file is not a GeoPackage (no gpkg_contents table).");
        }
        return database;
    } catch (error) {
        database?.close();
        if (error instanceof UnsupportedFileError) {
            throw error;
        }
        throw new UnsupportedFileError("This file cannot be opened as a GeoPackage: it may be damaged.");
    }
}

/**
 * Map an SQLite declared type to an attribute column type.
 *
 * @param {string} declared_type — type from PRAGMA table_info
 * @returns {"number"|"boolean"|"date"|"text"|null} null for BLOB columns (not imported)
 */
function columnTypeFromSqlite(declared_type) {
    const type = String(declared_type ?? "").toUpperCase();
    if (type === "BOOLEAN") return "boolean";
    if (type === "DATE" || type === "DATETIME") return "date";
    if (/INT|REAL|FLOA|DOUB|NUMERIC|DECIMAL/.test(type)) return "number";
    if (type === "BLOB") return null;
    return "text";
}

/**
 * Describe the CRS of a GeoPackage srs_id.
 *
 * @param {DatabaseSync} database — open GeoPackage
 * @param {number} srs_id — srs_id from gpkg_geometry_columns
 * @returns {{crs: string|null, label: string}} crs is an EPSG code or a WKT
 *   definition usable by resolveCrs; null when undefined in the file
 */
function describeSrs(database, srs_id) {
    const row = database.prepare(
        "SELECT srs_name, organization, organization_coordsys_id, definition FROM gpkg_spatial_ref_sys WHERE srs_id = ?"
    ).get(srs_id);
    if (!row || srs_id === 0 || srs_id === -1) {
        return { crs: null, label: "undefined" };
    }
    if (String(row.organization).toUpperCase() === "EPSG") {
        const code = normalizeCrsCode(row.organization_coordsys_id);
        if (code) {
            return { crs: code, label: `${code} ${row.srs_name ?? ""}`.trim() };
        }
    }
    const definition = String(row.definition ?? "").trim();
    if (definition && definition.toLowerCase() !== "undefined") {
        return { crs: definition, label: row.srs_name ?? "custom" };
    }
    return { crs: null, label: row.srs_name ?? "undefined" };
}

/**
 * List the feature layers of a GeoPackage with what the import wizard needs.
 *
 * @param {DatabaseSync} database — open GeoPackage
 * @returns {Array<{tableName: string, identifier: string, geometryColumn: string, geometryType: string,
 *   crs: string|null, crsLabel: string, featureCount: number,
 *   columns: Array<{name: string, type: string}>, primaryKey: string|null, supported: boolean}>}
 */
export function listFeatureLayers(database) {
    const declared = database.prepare(`
        SELECT contents.table_name, contents.identifier, geometry.column_name, geometry.geometry_type_name, geometry.srs_id
        FROM gpkg_contents AS contents
        JOIN gpkg_geometry_columns AS geometry ON geometry.table_name = contents.table_name
        WHERE contents.data_type = 'features'
        ORDER BY contents.table_name`).all();

    const layers = [];
    for (const entry of declared) {
        // Only real tables: a view can hide an endless recursive query that
        // would freeze the server (node:sqlite blocks the event loop).
        const exists = database.prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(entry.table_name);
        if (!exists) {
            continue;
        }
        const table_columns = database.prepare("SELECT name, type, pk FROM pragma_table_info(?)").all(entry.table_name);
        const primary_key = table_columns.find((column) => column.pk > 0)?.name ?? null;
        const columns = table_columns
            .filter((column) => column.name !== entry.column_name && column.name !== primary_key)
            .map((column) => ({ name: column.name, type: columnTypeFromSqlite(column.type) }))
            .filter((column) => column.type !== null);
        const { count: feature_count } = database.prepare(
            `SELECT COUNT(*) AS count FROM ${quoteSqlIdentifier(entry.table_name)}`).get();
        const srs = describeSrs(database, entry.srs_id);
        const geometry_type = String(entry.geometry_type_name).toUpperCase();
        layers.push({
            tableName: entry.table_name,
            identifier: entry.identifier || entry.table_name,
            geometryColumn: entry.column_name,
            geometryType: geometry_type,
            crs: srs.crs,
            crsLabel: srs.label,
            featureCount: feature_count,
            columns,
            primaryKey: primary_key,
            // GEOMETRY may still hold points only; rows are checked one by one.
            supported: ["POINT", "MULTIPOINT", "GEOMETRY"].includes(geometry_type),
        });
    }
    return layers;
}

/**
 * Read the features of one layer as points with attributes.
 *
 * @param {DatabaseSync} database — open GeoPackage
 * @param {ReturnType<typeof listFeatureLayers>[number]} layer — layer description
 * @param {number} [limit] — read at most this many rows (for previews)
 * @returns {{features: Array<{rowNumber: number, x: number, y: number, z: number|null,
 *   attributes: Record<string, unknown>}>, errors: Array<{rowNumber: number, message: string}>}}
 *   rowNumber is the feature id (primary key) when there is one, else the 1-based row position
 * @throws {FileTooLargeError} when the layer exceeds the import limits
 */
export function readFeatures(database, layer, limit = Infinity) {
    if (layer.featureCount > MAX_IMPORT_ROWS || layer.columns.length > MAX_IMPORT_COLUMNS) {
        throw new FileTooLargeError(
            `Layer "${layer.identifier}" has ${layer.featureCount} features and ${layer.columns.length} columns; ` +
            `the limit is ${MAX_IMPORT_ROWS} features and ${MAX_IMPORT_COLUMNS} columns.`
        );
    }
    const selected = [
        layer.primaryKey ? `${quoteSqlIdentifier(layer.primaryKey)} AS "__fid"` : "NULL AS \"__fid\"",
        `${quoteSqlIdentifier(layer.geometryColumn)} AS "__geom"`,
        ...layer.columns.map((column, index) => `${quoteSqlIdentifier(column.name)} AS "__c${index}"`),
    ].join(", ");
    const order = layer.primaryKey ? ` ORDER BY ${quoteSqlIdentifier(layer.primaryKey)}` : "";
    const limit_clause = Number.isFinite(limit) ? ` LIMIT ${Math.max(0, Math.floor(limit))}` : "";
    const statement = database.prepare(`SELECT ${selected} FROM ${quoteSqlIdentifier(layer.tableName)}${order}${limit_clause}`);

    const features = [];
    const errors = [];
    let position = 0;
    for (const row of statement.iterate()) {
        position += 1;
        const row_number = typeof row.__fid === "number" ? row.__fid : position;
        if (row.__geom === null || row.__geom === undefined) {
            errors.push({ rowNumber: row_number, message: "Feature has no geometry." });
            continue;
        }
        let point;
        try {
            point = decodeGpkgPoint(row.__geom);
        } catch (error) {
            errors.push({ rowNumber: row_number, message: error.message });
            continue;
        }
        if (point.empty) {
            errors.push({ rowNumber: row_number, message: "Feature has an empty geometry." });
            continue;
        }
        const attributes = {};
        layer.columns.forEach((column, index) => {
            let value = row[`__c${index}`];
            if (value instanceof Uint8Array) {
                value = null;
            } else if (column.type === "boolean" && typeof value === "number") {
                value = value !== 0;
            } else if (typeof value === "bigint") {
                value = Number(value);
            }
            attributes[column.name] = value ?? null;
        });
        features.push({ rowNumber: row_number, x: point.x, y: point.y, z: point.z, attributes });
    }
    return { features, errors };
}
