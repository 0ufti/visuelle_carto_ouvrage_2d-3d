/**
 * JSON-schema fragments shared by the routes.
 */

export const ID = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" };
export const NAME = { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" };
export const FINITE_NUMBER = { type: "number" };
export const NULLABLE_NUMBER = { type: ["number", "null"] };
export const SCALAR = { type: ["string", "number", "boolean", "null"] };
export const CRS_TEXT = { type: "string", minLength: 1, maxLength: 5000 };

/**
 * Params schema with the given id parameters.
 * @param {...string} names — parameter names, each a UUID
 * @returns {object} JSON schema for request params
 */
export function idParams(...names) {
    return {
        type: "object",
        required: names,
        additionalProperties: false,
        properties: Object.fromEntries(names.map((name) => [name, ID])),
    };
}

/**
 * Object schema refusing unknown keys.
 * @param {Record<string, object>} properties — property schemas
 * @param {string[]} [required] — required property names
 * @returns {object} JSON schema
 */
export function strictObject(properties, required = []) {
    return { type: "object", additionalProperties: false, required, properties };
}
