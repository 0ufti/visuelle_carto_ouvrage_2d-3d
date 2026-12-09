/**
 * Shape stored layers into what the Excel and GeoPackage writers write:
 * coordinates in the target CRS, column order, values and SQL types.
 *
 * Pure. When the target CRS is the layer's own source CRS, the stored source
 * coordinates are written back unchanged (lossless round trip); otherwise
 * they are reprojected from the stored WGS84 position.
 */

import { fromWgs84, normalizeCrsCode } from "./crs.js";
import { buildGpkgColumnNames, sanitizeSpreadsheetValue } from "./exportSanitize.js";

/**
 * Read an attribute without falling back to Object.prototype members
 * (a column named "constructor" must not yield a function).
 * @param {Record<string, unknown>} attributes — point attributes
 * @param {string} name — column name
 * @returns {unknown} the value, or null when the point has none
 */
export function ownAttribute(attributes, name) {
    return Object.hasOwn(attributes, name) ? attributes[name] ?? null : null;
}

/**
 * Coordinates of a point in the export CRS.
 *
 * @param {{longitude: number, latitude: number, sourceX: number, sourceY: number,
 *   sourceZ: number|null, height: number|null}} point — stored point
 * @param {string} layer_source_crs — the layer's source_crs (EPSG code or definition)
 * @param {{code: string, definition: string}} target — resolved export CRS
 * @returns {{x: number, y: number, z: number|null}} coordinates to write
 */
export function coordinatesForExport(point, layer_source_crs, target) {
    const z = point.sourceZ ?? point.height ?? null;
    const same_crs = target.code !== "CUSTOM"
        ? normalizeCrsCode(layer_source_crs) === target.code
        : layer_source_crs.trim() === target.definition.trim();
    if (same_crs) {
        return { x: point.sourceX, y: point.sourceY, z };
    }
    const { x, y } = fromWgs84(point.longitude, point.latitude, target.definition);
    return { x, y, z };
}

/**
 * Columns of a layer as written to a spreadsheet: the original order, with
 * X/Y(/Z) columns added at the front when the layer has none (GPKG imports).
 *
 * @param {Array<{name: string, type: string, role: string|null}>} columns — layer columns
 * @param {boolean} has_z — whether any point has a Z value
 * @returns {Array<{name: string, type: string, role: string|null}>} columns to write
 */
export function spreadsheetColumns(columns, has_z) {
    const result = [...columns];
    const taken = new Set(columns.map((column) => column.name.toLowerCase()));
    const uniqueName = (base) => {
        let candidate = base;
        let suffix = 2;
        while (taken.has(candidate.toLowerCase())) {
            candidate = `${base}_${suffix}`;
            suffix += 1;
        }
        taken.add(candidate.toLowerCase());
        return candidate;
    };
    const prefix = [];
    for (const role of has_z ? ["x", "y", "z"] : ["x", "y"]) {
        if (!columns.some((column) => column.role === role)) {
            prefix.push({ name: uniqueName(role.toUpperCase()), type: "number", role });
        }
    }
    return [...prefix, ...result];
}

/**
 * Build the header row and data rows of one layer's sheet.
 *
 * @param {{columns: object[], sourceCrs: string}} layer — stored layer
 * @param {object[]} points — stored points of the layer, in order
 * @param {{code: string, definition: string}} target — resolved export CRS
 * @returns {{headers: string[], rows: unknown[][]}} values already sanitised against formula injection
 */
export function buildSheetLayout(layer, points, target) {
    const has_z = points.some((point) => (point.sourceZ ?? point.height) !== null && (point.sourceZ ?? point.height) !== undefined);
    const columns = spreadsheetColumns(layer.columns, has_z);
    const rows = points.map((point) => {
        const coordinates = coordinatesForExport(point, layer.sourceCrs, target);
        return columns.map((column) => {
            if (column.role) {
                return coordinates[column.role];
            }
            return sanitizeSpreadsheetValue(ownAttribute(point.attributes, column.name));
        });
    });
    return { headers: columns.map((column) => sanitizeSpreadsheetValue(column.name)), rows };
}

const SQL_TYPE_BY_COLUMN_TYPE = { number: "REAL", boolean: "BOOLEAN", date: "TEXT", text: "TEXT" };

/**
 * Build the columns and features of one layer's GeoPackage table.
 *
 * Coordinate-role columns become the geometry; all other columns become
 * attribute columns. Dates are written as TEXT because GeoPackage DATE and
 * DATETIME demand exact formats that imported values do not always follow.
 *
 * @param {{columns: object[], sourceCrs: string}} layer — stored layer
 * @param {object[]} points — stored points of the layer, in order
 * @param {{code: string, definition: string}} target — resolved export CRS
 * @returns {{columns: Array<{attribute: string, columnName: string, sqlType: string, type: string}>,
 *   features: Array<{x: number, y: number, z: number|null, values: unknown[]}>, hasZ: boolean,
 *   extent: {minX: number, minY: number, maxX: number, maxY: number}|null}}
 */
export function buildGpkgLayout(layer, points, target) {
    const attribute_columns = layer.columns.filter((column) => !column.role);
    const names = buildGpkgColumnNames(attribute_columns.map((column) => column.name));
    const columns = attribute_columns.map((column) => ({
        attribute: column.name,
        columnName: names.get(column.name),
        sqlType: SQL_TYPE_BY_COLUMN_TYPE[column.type] ?? "TEXT",
        type: column.type,
    }));

    let extent = null;
    const features = points.map((point) => {
        const { x, y, z } = coordinatesForExport(point, layer.sourceCrs, target);
        extent = extent === null
            ? { minX: x, minY: y, maxX: x, maxY: y }
            : { minX: Math.min(extent.minX, x), minY: Math.min(extent.minY, y), maxX: Math.max(extent.maxX, x), maxY: Math.max(extent.maxY, y) };
        const values = columns.map((column) => {
            const value = ownAttribute(point.attributes, column.attribute);
            if (column.type === "boolean" && typeof value === "boolean") {
                return value ? 1 : 0;
            }
            // node:sqlite binds only numbers, strings, null, bigint and buffers.
            return typeof value === "boolean" ? String(value) : value;
        });
        return { x, y, z, values };
    });
    const has_z = features.some((feature) => feature.z !== null);
    return { columns, features, hasZ: has_z, extent };
}
