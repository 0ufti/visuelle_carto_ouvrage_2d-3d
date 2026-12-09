/**
 * Two-step import of an uploaded file into layers:
 * 1. preview: what is in the file (sheets / GPKG layers, columns, samples,
 *    guessed coordinate columns and CRS) so the user can choose;
 * 2. commit: build every selected layer, report invalid rows, and only write
 *    when there are none or the user explicitly accepted skipping them.
 */

import { CRS_PRESETS, guessCrs, resolveCrs } from "../logic/crs.js";
import {
    buildPoints, describeColumns, guessCoordinateColumns, parseNumber, validateCoordinateMapping,
} from "../logic/excelMapping.js";
import { toWgs84 } from "../logic/crs.js";
import { ValidationError } from "../errors.js";
import { listFeatureLayers, openGeoPackage, readFeatures } from "../io/gpkgReader.js";
import { readWorkbook } from "../io/xlsxReader.js";

const PREVIEW_ROWS = 20;
const GUESS_SAMPLE_SIZE = 200;
const MAX_REPORTED_ERRORS = 100;

/**
 * Describe the content of a pending import.
 *
 * @param {{path: string, format: "xlsx"|"gpkg"}} pending — located import file
 * @returns {Promise<object>} preview: { format, sources: [...] }
 */
export async function previewImport(pending) {
    if (pending.format === "xlsx") {
        const sheets = await readWorkbook(pending.path);
        return {
            format: "xlsx",
            sources: sheets.map((sheet) => {
                const mapping = guessCoordinateColumns(sheet.headers);
                const samples = mapping.x && mapping.y
                    ? sheet.rows.slice(0, GUESS_SAMPLE_SIZE).map(({ record }) => ({
                        x: parseNumber(record[mapping.x]), y: parseNumber(record[mapping.y]),
                    })).filter((point) => point.x !== null && point.y !== null)
                    : [];
                return {
                    name: sheet.name,
                    headers: sheet.headers,
                    rowCount: sheet.rows.length,
                    sampleRows: sheet.rows.slice(0, PREVIEW_ROWS),
                    guessedMapping: mapping,
                    crsGuess: guessCrs(samples),
                };
            }),
        };
    }

    const database = openGeoPackage(pending.path);
    try {
        return {
            format: "gpkg",
            sources: listFeatureLayers(database).map((layer) => {
                const sample = layer.supported ? readFeatures(database, layer, PREVIEW_ROWS) : { features: [], errors: [] };
                return {
                    name: layer.tableName,
                    identifier: layer.identifier,
                    geometryType: layer.geometryType,
                    supported: layer.supported,
                    crs: layer.crs,
                    crsLabel: layer.crsLabel,
                    featureCount: layer.featureCount,
                    headers: layer.columns.map((column) => column.name),
                    sampleRows: sample.features.map((feature) => ({
                        rowNumber: feature.rowNumber, record: feature.attributes, x: feature.x, y: feature.y, z: feature.z,
                    })),
                    crsGuess: guessCrs(sample.features),
                };
            }),
        };
    } finally {
        database.close();
    }
}

/**
 * Build the layers selected by the user, without writing anything.
 *
 * @param {{path: string, format: "xlsx"|"gpkg", originalFilename?: string}} pending — located import file
 * @param {Array<{source: string, name: string, mapping?: {x: string, y: string, z?: string|null},
 *   crs?: string}>} selections — what to import from the file
 * @returns {Promise<Array<{selection: object, layer: object, errors: object[]}>>} one entry per selection
 * @throws {ValidationError} when a selection is unusable (unknown source, bad mapping, unknown CRS)
 */
export async function buildImportLayers(pending, selections) {
    if (selections.length === 0) {
        throw new ValidationError("Select at least one sheet or layer to import.");
    }
    return pending.format === "xlsx"
        ? buildFromWorkbook(pending, selections)
        : buildFromGeoPackage(pending, selections);
}

/**
 * @param {{path: string}} pending — pending .xlsx
 * @param {object[]} selections — selected sheets
 * @returns {Promise<object[]>} built layers
 */
async function buildFromWorkbook(pending, selections) {
    const sheets = await readWorkbook(pending.path);
    return selections.map((selection) => {
        const sheet = sheets.find((candidate) => candidate.name === selection.source);
        if (!sheet) {
            throw new ValidationError(`Sheet "${selection.source}" is not in this workbook.`);
        }
        const mapping = { x: selection.mapping?.x ?? null, y: selection.mapping?.y ?? null, z: selection.mapping?.z ?? null };
        const problems = validateCoordinateMapping(sheet.headers, mapping);
        if (problems.length > 0) {
            throw new ValidationError(`Sheet "${sheet.name}": ${problems.join(" ")}`);
        }
        const crs = resolveCrsForImport(selection.crs, `Sheet "${sheet.name}"`);
        const { points, errors } = buildPoints(sheet.rows, mapping, crs.definition);
        return {
            selection,
            errors,
            layer: {
                name: selection.name,
                sourceType: "xlsx",
                sourceFilename: pending.originalFilename ?? null,
                sourceCrs: crs.code === "CUSTOM" ? crs.definition : crs.code,
                columns: describeColumns(sheet.headers, sheet.rows.map((row) => row.record), mapping),
                points,
            },
        };
    });
}

/**
 * @param {{path: string}} pending — pending .gpkg
 * @param {object[]} selections — selected layers
 * @returns {object[]} built layers
 */
function buildFromGeoPackage(pending, selections) {
    const database = openGeoPackage(pending.path);
    try {
        const layers = listFeatureLayers(database);
        return selections.map((selection) => {
            const source = layers.find((candidate) => candidate.tableName === selection.source);
            if (!source) {
                throw new ValidationError(`Layer "${selection.source}" is not in this GeoPackage.`);
            }
            if (!source.supported) {
                throw new ValidationError(`Layer "${source.identifier}" holds ${source.geometryType} geometries: only points can be imported.`);
            }
            const crs = resolveCrsForImport(selection.crs || source.crs, `Layer "${source.identifier}"`);
            const { features, errors } = readFeatures(database, source);
            const points = [];
            for (const feature of features) {
                try {
                    const position = toWgs84(feature.x, feature.y, crs.definition);
                    points.push({
                        sourceX: feature.x, sourceY: feature.y, sourceZ: feature.z,
                        longitude: position.longitude, latitude: position.latitude, height: feature.z,
                        attributes: feature.attributes,
                    });
                } catch (error) {
                    errors.push({ rowNumber: feature.rowNumber, message: error.message });
                }
            }
            return {
                selection,
                errors,
                layer: {
                    name: selection.name,
                    sourceType: "gpkg",
                    sourceFilename: pending.originalFilename ?? null,
                    sourceCrs: crs.code === "CUSTOM" ? crs.definition : crs.code,
                    columns: source.columns.map((column) => ({ ...column, role: null })),
                    points,
                },
            };
        });
    } finally {
        database.close();
    }
}

/**
 * Resolve the CRS chosen for one source, with a message naming that source.
 *
 * @param {string|null|undefined} crs — chosen CRS
 * @param {string} source_label — e.g. 'Sheet "Points"', used in errors
 * @returns {{code: string, definition: string}} resolved CRS
 * @throws {ValidationError} when no CRS is given or it cannot be resolved
 */
function resolveCrsForImport(crs, source_label) {
    if (!crs) {
        throw new ValidationError(`${source_label}: choose the coordinate system of the data (e.g. ${CRS_PRESETS[1].code}).`);
    }
    try {
        return resolveCrs(crs);
    } catch (error) {
        throw new ValidationError(`${source_label}: ${error.message}`);
    }
}

/**
 * Summarise row errors for the client, capping the list length.
 *
 * @param {Array<{selection: object, layer: object, errors: object[]}>} built — result of buildImportLayers
 * @returns {Array<{source: string, name: string, validCount: number, errorCount: number, errors: object[]}>}
 */
export function summarizeImport(built) {
    return built.map(({ selection, layer, errors }) => ({
        source: selection.source,
        name: selection.name,
        validCount: layer.points.length,
        errorCount: errors.length,
        errors: errors.slice(0, MAX_REPORTED_ERRORS),
    }));
}
