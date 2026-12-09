/**
 * Values and names made safe for exported files.
 *
 * - Spreadsheet cells: text starting with = + - @ TAB or CR is prefixed with an
 *   apostrophe so Excel/LibreOffice show it as text instead of running it as a
 *   formula (CSV/formula injection). Re-importing our own export strips it back.
 * - GeoPackage: table and column names come from user data, so they are made
 *   unique and quoted as SQL identifiers; never concatenated raw.
 */

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/**
 * Make a value safe to write in a spreadsheet cell.
 *
 * Numbers, booleans and null pass through unchanged; only text is touched.
 *
 * @param {unknown} value — attribute value
 * @returns {unknown} the value, with "'" prepended to dangerous text
 */
export function sanitizeSpreadsheetValue(value) {
    if (typeof value === "string" && FORMULA_TRIGGER.test(value)) {
        return `'${value}`;
    }
    return value;
}

/**
 * Undo sanitizeSpreadsheetValue when re-importing a file this app exported.
 *
 * Only strips the apostrophe when what follows is a formula trigger, so a
 * user's own leading apostrophe on ordinary text is kept.
 *
 * @param {unknown} value — cell value read back from a spreadsheet
 * @returns {unknown} the original value
 */
export function restoreSpreadsheetValue(value) {
    if (typeof value === "string" && value.length > 1 && value[0] === "'" && FORMULA_TRIGGER.test(value.slice(1))) {
        return value.slice(1);
    }
    return value;
}

/**
 * Quote a name as an SQLite identifier.
 *
 * @param {string} name — table or column name
 * @returns {string} name wrapped in double quotes with inner quotes doubled
 * @throws {Error} when the name is empty or contains a NUL character
 */
export function quoteSqlIdentifier(name) {
    if (typeof name !== "string" || name.length === 0 || name.includes("\u0000")) {
        throw new Error(`Invalid SQL identifier ${JSON.stringify(name)}.`);
    }
    return `"${name.replaceAll("\"", "\"\"")}"`;
}

/**
 * Choose GeoPackage column names for a layer's attributes.
 *
 * Names stay as close to the originals as possible (accents and spaces are
 * allowed when quoted) but must be unique case-insensitively, not collide with
 * the reserved fid/geom columns, and not start with "gpkg_" or "rtree_".
 *
 * @param {string[]} attribute_names — attribute names in layer order
 * @param {string[]} [reserved_names] — names already taken (default: fid, geom)
 * @returns {Map<string, string>} attribute name → column name to write
 */
export function buildGpkgColumnNames(attribute_names, reserved_names = ["fid", "geom"]) {
    const used = new Set(reserved_names.map((name) => name.toLowerCase()));
    const result = new Map();
    for (const original of attribute_names) {
        let base = String(original).replace(/[\u0000-\u001f]/g, "").trim() || "column";
        if (/^(gpkg_|rtree_|sqlite_)/i.test(base)) {
            base = `attr_${base}`;
        }
        let candidate = base;
        let suffix = 2;
        while (used.has(candidate.toLowerCase())) {
            candidate = `${base}_${suffix}`;
            suffix += 1;
        }
        used.add(candidate.toLowerCase());
        result.set(original, candidate);
    }
    return result;
}

/**
 * Turn a layer name into a valid, unique Excel sheet name.
 *
 * Excel forbids : \ / ? * [ ], a leading or trailing apostrophe, names longer
 * than 31 characters, the reserved name "History", and duplicates
 * (case-insensitive).
 *
 * @param {string} layer_name — human-readable layer name
 * @param {Set<string>} used_sheet_names — lower-cased names already in the workbook (updated)
 * @returns {string} the sheet name to create
 */
export function makeSheetName(layer_name, used_sheet_names) {
    // Trimming and apostrophe stripping are repeated after every cut, because
    // truncation can expose a new leading/trailing apostrophe or space.
    const tidy = (text) => text.replace(/^[\s']+|[\s']+$/g, "");
    let base = tidy(String(layer_name).replace(/[:\\/?*[\]\u0000-\u001f]/g, "_"));
    if (base === "" || base.toLowerCase() === "history") {
        base = base === "" ? "Layer" : `${base}_`;
    }
    base = tidy(base.slice(0, 31)) || "Layer";
    let candidate = base;
    let suffix = 2;
    while (used_sheet_names.has(candidate.toLowerCase())) {
        const suffix_text = ` (${suffix})`;
        candidate = (tidy(base.slice(0, 31 - suffix_text.length)) || "Layer") + suffix_text;
        suffix += 1;
    }
    used_sheet_names.add(candidate.toLowerCase());
    return candidate;
}

/**
 * Turn a layer name into a GeoPackage table name: ASCII letters, digits and
 * underscores, starting with a letter, unique case-insensitively.
 *
 * ASCII-only because some GIS tools mishandle non-ASCII table names; the
 * original layer name is kept in gpkg_contents.identifier.
 *
 * @param {string} layer_name — human-readable layer name
 * @param {Set<string>} used_table_names — lower-cased names already used in the file (updated)
 * @returns {string} the table name to create
 */
export function makeGpkgTableName(layer_name, used_table_names) {
    let base = String(layer_name)
        .normalize("NFD").replace(/[̀-ͯ]/g, "")
        .replace(/[^A-Za-z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 60);
    if (!/^[A-Za-z]/.test(base)) {
        base = `layer_${base}`.replace(/_+$/, "");
    }
    if (/^(gpkg_|rtree_|sqlite_)/i.test(base)) {
        base = `layer_${base}`;
    }
    let candidate = base;
    let suffix = 2;
    while (used_table_names.has(candidate.toLowerCase())) {
        candidate = `${base}_${suffix}`;
        suffix += 1;
    }
    used_table_names.add(candidate.toLowerCase());
    return candidate;
}
