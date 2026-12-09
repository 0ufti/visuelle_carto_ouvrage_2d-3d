/**
 * Work out a point's stored position after an edit.
 *
 * A point can be moved either in its layer's own CRS (sourceX/sourceY, as
 * typed in the attribute table) or in WGS84 (longitude/latitude, as dragged on
 * the map). Both representations are stored; this keeps them consistent.
 */

import { fromWgs84, toWgs84 } from "./crs.js";

/**
 * Compute the full position of a new or edited point.
 *
 * @param {{longitude: number, latitude: number, height: number|null, sourceX: number,
 *   sourceY: number, sourceZ: number|null}|null} current — stored position, null for a new point
 * @param {{sourceX?: number, sourceY?: number, sourceZ?: number|null, longitude?: number,
 *   latitude?: number, height?: number|null}} changes — requested changes
 * @param {string} layer_crs_definition — proj4 definition of the layer's source CRS
 * @returns {{longitude: number, latitude: number, height: number|null, sourceX: number,
 *   sourceY: number, sourceZ: number|null}} new position
 * @throws {Error} when both representations are given, a new point lacks a
 *   position, or reprojection fails (CrsError)
 */
export function resolvePointPosition(current, changes, layer_crs_definition) {
    const changes_source = changes.sourceX !== undefined || changes.sourceY !== undefined;
    const changes_wgs84 = changes.longitude !== undefined || changes.latitude !== undefined;
    if (changes_source && changes_wgs84) {
        throw new Error("Give either sourceX/sourceY or longitude/latitude, not both.");
    }
    if (changes.sourceZ !== undefined && changes.height !== undefined && changes.sourceZ !== changes.height) {
        throw new Error("sourceZ and height must be equal when both are given.");
    }
    const z_change = changes.sourceZ !== undefined ? changes.sourceZ : changes.height;
    const z = z_change !== undefined ? z_change : current?.sourceZ ?? current?.height ?? null;

    if (changes_source) {
        const source_x = changes.sourceX ?? current?.sourceX;
        const source_y = changes.sourceY ?? current?.sourceY;
        if (source_x === undefined || source_y === undefined) {
            throw new Error("A new point needs both X and Y.");
        }
        const { longitude, latitude } = toWgs84(source_x, source_y, layer_crs_definition);
        return { longitude, latitude, height: z, sourceX: source_x, sourceY: source_y, sourceZ: z };
    }
    if (changes_wgs84) {
        const longitude = changes.longitude ?? current?.longitude;
        const latitude = changes.latitude ?? current?.latitude;
        if (longitude === undefined || latitude === undefined) {
            throw new Error("A new point needs both longitude and latitude.");
        }
        const { x, y } = fromWgs84(longitude, latitude, layer_crs_definition);
        return { longitude, latitude, height: z, sourceX: x, sourceY: y, sourceZ: z };
    }
    if (!current) {
        throw new Error("A new point needs a position (X and Y, or longitude and latitude).");
    }
    return { ...current, height: z, sourceZ: z };
}
