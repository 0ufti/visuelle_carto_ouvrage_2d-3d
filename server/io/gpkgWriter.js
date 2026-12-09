/**
 * Write layers to a new GeoPackage file (OGC GeoPackage 1.3), one feature
 * table of points per layer.
 *
 * The target CRS is declared by EPSG organisation and code; GDAL/QGIS resolve
 * the CRS from those fields, so the definition column only carries full WKT
 * for EPSG:4326 (required by the spec) and "undefined" otherwise.
 */

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { buildGpkgLayout } from "../logic/exportLayout.js";
import { makeGpkgTableName, quoteSqlIdentifier } from "../logic/exportSanitize.js";
import { encodeGpkgPoint } from "../logic/gpkgGeometry.js";
import { CRS_PRESETS } from "../logic/crs.js";

const GPKG_APPLICATION_ID = 0x47504b47; // "GPKG"
const GPKG_USER_VERSION = 10300; // 1.3.0

const WGS84_WKT = "GEOGCS[\"WGS 84\",DATUM[\"WGS_1984\",SPHEROID[\"WGS 84\",6378137,298.257223563," +
    "AUTHORITY[\"EPSG\",\"7030\"]],AUTHORITY[\"EPSG\",\"6326\"]],PRIMEM[\"Greenwich\",0,AUTHORITY[\"EPSG\",\"8901\"]]," +
    "UNIT[\"degree\",0.0174532925199433,AUTHORITY[\"EPSG\",\"9122\"]],AUTHORITY[\"EPSG\",\"4326\"]]";

const CORE_SCHEMA = `
    CREATE TABLE gpkg_spatial_ref_sys (
        srs_name TEXT NOT NULL,
        srs_id INTEGER PRIMARY KEY,
        organization TEXT NOT NULL,
        organization_coordsys_id INTEGER NOT NULL,
        definition TEXT NOT NULL,
        description TEXT
    );
    CREATE TABLE gpkg_contents (
        table_name TEXT NOT NULL PRIMARY KEY,
        data_type TEXT NOT NULL,
        identifier TEXT UNIQUE,
        description TEXT DEFAULT '',
        last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
        srs_id INTEGER,
        CONSTRAINT fk_gc_r_srs_id FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
    );
    CREATE TABLE gpkg_geometry_columns (
        table_name TEXT NOT NULL,
        column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL,
        srs_id INTEGER NOT NULL,
        z TINYINT NOT NULL,
        m TINYINT NOT NULL,
        CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
        CONSTRAINT uk_gc_table_name UNIQUE (table_name),
        CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
        CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
    );
`;

/**
 * Write a GeoPackage file. An existing file at the path is replaced.
 *
 * @param {string} file_path — where to create the .gpkg
 * @param {Array<{layer: object, points: object[]}>} layers_with_points — layers to export
 * @param {{code: string, definition: string}} target — resolved export CRS; must be an EPSG code
 * @throws {Error} when the target CRS is not an EPSG code
 */
export function writeGeoPackage(file_path, layers_with_points, target) {
    const epsg_match = /^EPSG:(\d+)$/.exec(target.code);
    if (!epsg_match) {
        throw new Error("GeoPackage export needs an EPSG coordinate system (choose one from the list).");
    }
    const srs_id = Number(epsg_match[1]);
    fs.rmSync(file_path, { force: true });

    const database = new DatabaseSync(file_path);
    try {
        database.exec(`PRAGMA application_id = ${GPKG_APPLICATION_ID}`);
        database.exec(`PRAGMA user_version = ${GPKG_USER_VERSION}`);
        database.exec("BEGIN");
        database.exec(CORE_SCHEMA);

        const insert_srs = database.prepare(`INSERT INTO gpkg_spatial_ref_sys
            (srs_name, srs_id, organization, organization_coordsys_id, definition, description) VALUES (?, ?, ?, ?, ?, ?)`);
        insert_srs.run("Undefined cartesian SRS", -1, "NONE", -1, "undefined", "undefined cartesian coordinate reference system");
        insert_srs.run("Undefined geographic SRS", 0, "NONE", 0, "undefined", "undefined geographic coordinate reference system");
        insert_srs.run("WGS 84 geodetic", 4326, "EPSG", 4326, WGS84_WKT, "longitude/latitude coordinates in decimal degrees on the WGS 84 spheroid");
        if (srs_id !== 4326) {
            const label = CRS_PRESETS.find((preset) => preset.code === target.code)?.label ?? target.code;
            insert_srs.run(label, srs_id, "EPSG", srs_id, "undefined", null);
        }

        const used_table_names = new Set();
        const used_identifiers = new Set();
        for (const { layer, points } of layers_with_points) {
            const layout = buildGpkgLayout(layer, points, target);
            const table_name = makeGpkgTableName(layer.name, used_table_names);
            let identifier = layer.name;
            for (let suffix = 2; used_identifiers.has(identifier.toLowerCase()); suffix++) {
                identifier = `${layer.name} (${suffix})`;
            }
            used_identifiers.add(identifier.toLowerCase());

            const column_definitions = [
                "\"fid\" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL",
                "\"geom\" POINT",
                ...layout.columns.map((column) => `${quoteSqlIdentifier(column.columnName)} ${column.sqlType}`),
            ];
            database.exec(`CREATE TABLE ${quoteSqlIdentifier(table_name)} (${column_definitions.join(", ")})`);

            database.prepare(`INSERT INTO gpkg_contents (table_name, data_type, identifier, description, min_x, min_y, max_x, max_y, srs_id)
                              VALUES (?, 'features', ?, '', ?, ?, ?, ?, ?)`)
                .run(table_name, identifier, layout.extent?.minX ?? null, layout.extent?.minY ?? null,
                    layout.extent?.maxX ?? null, layout.extent?.maxY ?? null, srs_id);
            database.prepare(`INSERT INTO gpkg_geometry_columns (table_name, column_name, geometry_type_name, srs_id, z, m)
                              VALUES (?, 'geom', 'POINT', ?, ?, 0)`)
                .run(table_name, srs_id, layout.hasZ ? 1 : 0);

            const placeholders = ["?", ...layout.columns.map(() => "?")].join(", ");
            const column_list = ["\"geom\"", ...layout.columns.map((column) => quoteSqlIdentifier(column.columnName))].join(", ");
            const insert_feature = database.prepare(
                `INSERT INTO ${quoteSqlIdentifier(table_name)} (${column_list}) VALUES (${placeholders})`);
            for (const feature of layout.features) {
                insert_feature.run(encodeGpkgPoint({ x: feature.x, y: feature.y, z: feature.z }, srs_id), ...feature.values);
            }
        }
        database.exec("COMMIT");
    } catch (error) {
        // No rollback needed: the half-written file is deleted below.
        database.close();
        fs.rmSync(file_path, { force: true });
        throw error;
    }
    database.close();
}
