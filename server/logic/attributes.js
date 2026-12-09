/**
 * Rules for editing point attributes and layer columns in the app.
 *
 * A layer's columns (layers.columns_json) are the schema of its points'
 * attributes: edits may only touch declared, non-coordinate columns, with a
 * value matching the column type, so exports keep consistent columns.
 */

export const COLUMN_TYPES = Object.freeze(["text", "number", "boolean", "date"]);
export const MAX_TEXT_LENGTH = 10000;
export const MAX_COLUMN_NAME_LENGTH = 100;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Check whether a value fits a column type.
 *
 * Text columns also accept numbers and booleans, because spreadsheet columns
 * with mixed content are typed "text" on import and already hold such values.
 *
 * @param {string} column_type — one of COLUMN_TYPES
 * @param {unknown} value — candidate value
 * @returns {string|null} a problem description, or null when the value fits
 */
export function checkValueForType(column_type, value) {
    if (value === null) {
        return null;
    }
    switch (column_type) {
        case "number":
            return typeof value === "number" && Number.isFinite(value) ? null : "expects a number";
        case "boolean":
            return typeof value === "boolean" ? null : "expects true or false";
        case "date":
            return typeof value === "string" && ISO_DATE.test(value) ? null : "expects a date (YYYY-MM-DD)";
        case "text":
            if (typeof value === "string") {
                return value.length <= MAX_TEXT_LENGTH ? null : `is limited to ${MAX_TEXT_LENGTH} characters`;
            }
            return (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean" ? null : "expects text";
        default:
            return `has an unknown type "${column_type}"`;
    }
}

/**
 * Validate attribute changes against a layer's columns.
 *
 * @param {Array<{name: string, type: string, role: string|null}>} columns — layer columns
 * @param {Record<string, unknown>} attributes — changes keyed by column name
 * @returns {string[]} problems (empty when every change is acceptable)
 */
export function validateAttributeChanges(columns, attributes) {
    const problems = [];
    const editable = new Map(columns.filter((column) => !column.role).map((column) => [column.name, column]));
    for (const [name, value] of Object.entries(attributes)) {
        const column = editable.get(name);
        if (!column) {
            const is_coordinate = columns.some((candidate) => candidate.name === name && candidate.role);
            problems.push(is_coordinate
                ? `"${name}" is a coordinate column: change the position instead.`
                : `Column "${name}" does not exist in this layer: add the column first.`);
            continue;
        }
        const problem = checkValueForType(column.type, value);
        if (problem) {
            problems.push(`Column "${name}" ${problem}.`);
        }
    }
    return problems;
}

/**
 * Validate a column about to be added to a layer.
 *
 * @param {Array<{name: string}>} columns — existing columns
 * @param {string} name — new column name
 * @param {string} type — new column type
 * @returns {string[]} problems (empty when the column can be added)
 */
export function validateNewColumn(columns, name, type) {
    const problems = [];
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (trimmed === "") {
        problems.push("The column needs a name.");
    } else if (trimmed.length > MAX_COLUMN_NAME_LENGTH) {
        problems.push(`Column names are limited to ${MAX_COLUMN_NAME_LENGTH} characters.`);
    } else if (/[\u0000-\u001f]/.test(trimmed)) {
        problems.push("Column names cannot contain control characters.");
    } else if (columns.some((column) => column.name.toLowerCase() === trimmed.toLowerCase())) {
        problems.push(`A column named "${trimmed}" already exists (names are not case-sensitive).`);
    }
    if (!COLUMN_TYPES.includes(type)) {
        problems.push(`Column type must be one of: ${COLUMN_TYPES.join(", ")}.`);
    }
    return problems;
}
