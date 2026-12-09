/**
 * Turning spreadsheet rows into points: cell normalisation, header clean-up,
 * guessing which columns hold X/Y/Z, number parsing (French/Belgian decimal
 * commas included), column typing and per-row validation.
 *
 * Pure: the caller reads the workbook (exceljs) and passes plain values. A bad
 * row never stops the import; it is reported with its spreadsheet row number
 * so the user can fix the file or accept skipping it.
 */

import { toWgs84 } from "./crs.js";

/** Largest sheet accepted in one import (rows × columns), against memory exhaustion. */
export const MAX_IMPORT_ROWS = 200000;
export const MAX_IMPORT_COLUMNS = 500;

/**
 * Convert an exceljs cell value to a plain scalar.
 *
 * Handles formulas ({ formula, result }), rich text, hyperlinks, errors
 * ({ error }) and dates (returned as ISO strings so they survive JSON).
 *
 * @param {unknown} cell_value — value as exceljs exposes it (cell.value)
 * @returns {string|number|boolean|null} plain value; null for empty cells and errors
 */
export function normalizeCellValue(cell_value) {
    if (cell_value === null || cell_value === undefined) {
        return null;
    }
    if (cell_value instanceof Date) {
        return Number.isNaN(cell_value.getTime()) ? null : cell_value.toISOString();
    }
    if (typeof cell_value === "number") {
        return Number.isFinite(cell_value) ? cell_value : null;
    }
    if (typeof cell_value === "string") {
        return cell_value.trim() === "" ? null : cell_value;
    }
    if (typeof cell_value === "boolean") {
        return cell_value;
    }
    if (typeof cell_value === "object") {
        if ("error" in cell_value) {
            return null;
        }
        if ("result" in cell_value) {
            return normalizeCellValue(cell_value.result);
        }
        if (Array.isArray(cell_value.richText)) {
            return normalizeCellValue(cell_value.richText.map((run) => run.text ?? "").join(""));
        }
        if ("text" in cell_value) {
            return normalizeCellValue(cell_value.text);
        }
    }
    return null;
}

/**
 * Make header names usable as attribute keys: trimmed, non-empty, unique.
 *
 * Empty headers become "Column <n>" (1-based); duplicates get " (2)", " (3)"…
 * Uniqueness is case-insensitive because GPKG/SQLite column names are.
 *
 * @param {unknown[]} raw_headers — first-row values, in column order
 * @returns {string[]} cleaned names, same length and order
 */
export function normalizeHeaders(raw_headers) {
    const used_names = new Set();
    return raw_headers.map((raw_header, index) => {
        const value = normalizeCellValue(raw_header);
        const base_name = value === null ? `Column ${index + 1}` : String(value).replace(/\s+/g, " ").trim();
        let candidate = base_name;
        let suffix = 2;
        while (used_names.has(candidate.toLowerCase())) {
            candidate = `${base_name} (${suffix})`;
            suffix += 1;
        }
        used_names.add(candidate.toLowerCase());
        return candidate;
    });
}

/**
 * Lowercase, strip accents and non-alphanumerics, for header matching.
 *
 * @param {string} header — header name
 * @returns {string} simplified key, e.g. "Coordonnée X (m)" → "coordonneexm"
 */
function simplifyHeader(header) {
    return header.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

const COORDINATE_HEADER_PATTERNS = {
    x: [/^x$/, /^(coord|coordonnee|coordinate)?x(m|lambert|l72|l08)?$/, /^(easting|east|est)$/, /^(lon|long|longitude|lng)$/],
    y: [/^y$/, /^(coord|coordonnee|coordinate)?y(m|lambert|l72|l08)?$/, /^(northing|north|nord)$/, /^(lat|latitude)$/],
    z: [/^z$/, /^(coord|coordonnee|coordinate)?z(m|taw|dng)?$/, /^(alt|altitude|height|hauteur|elevation|elev|cote|niveau|h|ztaw)$/],
};

/**
 * Guess which headers hold the X, Y and Z coordinates.
 *
 * The first matching header wins for each axis; a header is never used twice.
 *
 * @param {string[]} headers — cleaned header names
 * @returns {{x: string|null, y: string|null, z: string|null}} header per axis, null when not found
 */
export function guessCoordinateColumns(headers) {
    const result = { x: null, y: null, z: null };
    const simplified = headers.map(simplifyHeader);
    for (const axis of ["x", "y", "z"]) {
        for (const pattern of COORDINATE_HEADER_PATTERNS[axis]) {
            const index = simplified.findIndex((key, i) => pattern.test(key) && !Object.values(result).includes(headers[i]));
            if (index !== -1) {
                result[axis] = headers[index];
                break;
            }
        }
    }
    return result;
}

/**
 * Parse a number written either in Excel's native form or as text.
 *
 * Accepts "150000.5", "150000,5", "150 000,5" (incl. non-breaking spaces),
 * "1.234.567,8" and "1,234,567.8": when both separators appear, the last one is
 * the decimal mark. A single comma is a decimal mark (Belgian convention).
 *
 * @param {unknown} value — normalised cell value
 * @returns {number|null} the number, or null when the value is empty or not numeric
 */
export function parseNumber(value) {
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value !== "string") {
        return null;
    }
    let text = value.replace(/[\s  ']/g, "");
    if (!/^[+-]?[\d.,]+$/.test(text) || !/\d/.test(text)) {
        return null;
    }
    const last_comma = text.lastIndexOf(",");
    const last_dot = text.lastIndexOf(".");
    if (last_comma !== -1 && last_dot !== -1) {
        const decimal_mark = last_comma > last_dot ? "," : ".";
        const thousands_mark = decimal_mark === "," ? "." : ",";
        text = text.split(thousands_mark).join("").replace(decimal_mark, ".");
    } else if (last_comma !== -1) {
        if (text.indexOf(",") !== last_comma) {
            // "1,234,567": several commas can only be thousands separators.
            text = text.split(",").join("");
        } else {
            text = text.replace(",", ".");
        }
    } else if (last_dot !== -1 && text.indexOf(".") !== last_dot) {
        text = text.split(".").join("");
    }
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Infer a column's type from its values, ignoring empty cells.
 *
 * @param {Array<string|number|boolean|null>} values — normalised values of one column
 * @returns {"number"|"boolean"|"date"|"text"} the narrowest type every non-empty value fits
 */
export function inferColumnType(values) {
    const present = values.filter((value) => value !== null && value !== undefined);
    if (present.length === 0) {
        return "text";
    }
    if (present.every((value) => typeof value === "number")) {
        return "number";
    }
    if (present.every((value) => typeof value === "boolean")) {
        return "boolean";
    }
    const iso_date = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
    if (present.every((value) => typeof value === "string" && iso_date.test(value))) {
        return "date";
    }
    return "text";
}

/**
 * Validate a coordinate-column mapping against the headers.
 *
 * @param {string[]} headers — cleaned header names
 * @param {{x: string|null, y: string|null, z?: string|null}} mapping — chosen columns
 * @returns {string[]} problems found (empty when the mapping is usable)
 */
export function validateCoordinateMapping(headers, mapping) {
    const problems = [];
    for (const axis of ["x", "y"]) {
        if (!mapping[axis]) {
            problems.push(`Choose the column holding ${axis.toUpperCase()}.`);
        } else if (!headers.includes(mapping[axis])) {
            problems.push(`Column "${mapping[axis]}" chosen for ${axis.toUpperCase()} does not exist in the sheet.`);
        }
    }
    if (mapping.z && !headers.includes(mapping.z)) {
        problems.push(`Column "${mapping.z}" chosen for Z does not exist in the sheet.`);
    }
    const chosen = [mapping.x, mapping.y, mapping.z].filter(Boolean);
    if (new Set(chosen).size !== chosen.length) {
        problems.push("The same column cannot be used for two axes.");
    }
    return problems;
}

/**
 * Describe the layer's columns: name, inferred type and coordinate role.
 *
 * @param {string[]} headers — cleaned header names, in order
 * @param {Array<Record<string, string|number|boolean|null>>} records — rows keyed by header
 * @param {{x: string, y: string, z?: string|null}} mapping — coordinate columns
 * @returns {Array<{name: string, type: string, role: "x"|"y"|"z"|null}>} one entry per header
 */
export function describeColumns(headers, records, mapping) {
    return headers.map((name) => {
        const role = name === mapping.x ? "x" : name === mapping.y ? "y" : name === mapping.z ? "z" : null;
        const type = role ? "number" : inferColumnType(records.map((record) => record[name] ?? null));
        return { name, type, role };
    });
}

/**
 * Build point records from spreadsheet rows, reprojecting them to WGS84.
 *
 * Rows that are completely empty are skipped silently; rows with missing or
 * non-numeric coordinates, or that do not reproject onto the globe, are
 * reported in `errors` and left out of `points`.
 *
 * @param {Array<{rowNumber: number, record: Record<string, string|number|boolean|null>}>} rows —
 *   data rows with their spreadsheet row number (1-based, as Excel shows it)
 * @param {{x: string, y: string, z?: string|null}} mapping — coordinate columns (already validated)
 * @param {string} source_definition — proj4 definition of the source CRS
 * @returns {{points: Array<{rowNumber: number, sourceX: number, sourceY: number, sourceZ: number|null,
 *   longitude: number, latitude: number, height: number|null, attributes: Record<string, unknown>}>,
 *   errors: Array<{rowNumber: number, message: string}>}}
 */
export function buildPoints(rows, mapping, source_definition) {
    const points = [];
    const errors = [];
    for (const { rowNumber: row_number, record } of rows) {
        if (Object.values(record).every((value) => value === null || value === undefined)) {
            continue;
        }
        const source_x = parseNumber(record[mapping.x]);
        const source_y = parseNumber(record[mapping.y]);
        if (source_x === null || source_y === null) {
            errors.push({
                rowNumber: row_number,
                message: `X or Y is empty or not a number (X="${record[mapping.x] ?? ""}", Y="${record[mapping.y] ?? ""}").`,
            });
            continue;
        }
        let source_z = null;
        if (mapping.z) {
            const raw_z = record[mapping.z];
            source_z = parseNumber(raw_z);
            if (source_z === null && raw_z !== null && raw_z !== undefined) {
                errors.push({ rowNumber: row_number, message: `Z "${raw_z}" is not a number.` });
                continue;
            }
        }
        let position;
        try {
            position = toWgs84(source_x, source_y, source_definition);
        } catch (error) {
            errors.push({ rowNumber: row_number, message: error.message });
            continue;
        }
        const attributes = {};
        for (const [name, value] of Object.entries(record)) {
            if (name !== mapping.x && name !== mapping.y && name !== mapping.z) {
                attributes[name] = value ?? null;
            }
        }
        points.push({
            rowNumber: row_number,
            sourceX: source_x,
            sourceY: source_y,
            sourceZ: source_z,
            longitude: position.longitude,
            latitude: position.latitude,
            // Heights are assumed metric and close to ellipsoidal; the 3D view
            // can offset them per layer later if a vertical datum matters.
            height: source_z,
            attributes,
        });
    }
    return { points, errors };
}
