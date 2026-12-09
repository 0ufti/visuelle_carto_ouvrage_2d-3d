/**
 * Coordinate reference systems: presets, code normalisation, guessing the CRS
 * of imported coordinates, and reprojection to/from WGS84 (used by the map).
 *
 * Pure functions around proj4; the guess is only a suggestion: the import UI
 * always asks the user to confirm it, because Lambert 2008 and UTM 31N ranges
 * can overlap with other systems outside Belgium.
 */

import proj4 from "proj4";

/** CRS offered in the import wizard. Definitions come from epsg.io (proj4 format). */
export const CRS_PRESETS = Object.freeze([
    {
        code: "EPSG:4326",
        label: "WGS 84 (GPS latitude / longitude)",
        definition: "+proj=longlat +datum=WGS84 +no_defs",
        // Axis order used in spreadsheets and GPKG: x = longitude, y = latitude.
        bounds: { min_x: -180, max_x: 180, min_y: -90, max_y: 90 },
    },
    {
        code: "EPSG:31370",
        label: "Belge 1972 / Belgian Lambert 72",
        definition: "+proj=lcc +lat_0=90 +lon_0=4.36748666666667 +lat_1=51.1666672333333 +lat_2=49.8333339 " +
            "+x_0=150000.013 +y_0=5400088.438 +ellps=intl " +
            "+towgs84=-106.8686,52.2978,-103.7239,0.3366,-0.457,1.8422,-1.2747 +units=m +no_defs",
        bounds: { min_x: 0, max_x: 300000, min_y: 0, max_y: 300000 },
    },
    {
        code: "EPSG:3812",
        label: "ETRS89 / Belgian Lambert 2008",
        definition: "+proj=lcc +lat_0=50.797815 +lon_0=4.35921583333333 +lat_1=49.8333333333333 " +
            "+lat_2=51.1666666666667 +x_0=649328 +y_0=665262 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
        bounds: { min_x: 500000, max_x: 800000, min_y: 500000, max_y: 800000 },
    },
    {
        code: "EPSG:32631",
        label: "WGS 84 / UTM zone 31N",
        definition: "+proj=utm +zone=31 +datum=WGS84 +units=m +no_defs",
        bounds: { min_x: 160000, max_x: 840000, min_y: 0, max_y: 9400000 },
    },
    {
        code: "EPSG:3857",
        label: "WGS 84 / Pseudo-Mercator (web maps)",
        definition: "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs",
        bounds: { min_x: -20037508.34, max_x: 20037508.34, min_y: -20048966.1, max_y: 20048966.1 },
    },
]);

/** Raised when a CRS cannot be identified or coordinates cannot be reprojected. */
export class CrsError extends Error {
    /** @param {string} message — what failed and how to fix it */
    constructor(message) {
        super(message);
        this.name = "CrsError";
    }
}

/**
 * Normalise the many spellings of an EPSG code to "EPSG:<number>".
 *
 * Accepts "31370", "epsg:31370", "EPSG::31370", "urn:ogc:def:crs:EPSG::31370",
 * "http://www.opengis.net/def/crs/EPSG/0/31370" and "CRS84" (→ EPSG:4326).
 *
 * @param {string|number} raw_code — user input or a code read from a file
 * @returns {string|null} "EPSG:<number>", or null when it is not an EPSG code
 */
export function normalizeCrsCode(raw_code) {
    if (raw_code === null || raw_code === undefined) {
        return null;
    }
    const text = String(raw_code).trim();
    if (/^(urn:ogc:def:crs:OGC:1\.3:)?CRS84$/i.test(text)) {
        return "EPSG:4326";
    }
    const match = /^(?:urn:ogc:def:crs:EPSG:[\d.]*:|https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/\d+\/|EPSG:{1,2})?(\d{4,6})$/i.exec(text);
    return match ? `EPSG:${Number(match[1])}` : null;
}

/**
 * Find the proj4 definition for a CRS.
 *
 * @param {string} crs — an EPSG code (any spelling normalizeCrsCode accepts),
 *   or a raw proj4 string ("+proj=...") / WKT definition
 * @param {Record<string, string>} [extra_definitions] — definitions keyed by
 *   "EPSG:<n>", e.g. read from a GeoPackage's gpkg_spatial_ref_sys table
 * @returns {{code: string, definition: string}} code ("CUSTOM" for raw definitions) and definition
 * @throws {CrsError} when the CRS is unknown or the definition is rejected by proj4
 */
export function resolveCrs(crs, extra_definitions = {}) {
    const text = String(crs ?? "").trim();
    if (text === "") {
        throw new CrsError("No coordinate system given: pick one from the list or enter an EPSG code.");
    }

    const is_raw_definition = text.startsWith("+") || /^(PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS|COMPD_CS)\s*\[/i.test(text);
    if (is_raw_definition) {
        assertDefinitionUsable(text);
        return { code: "CUSTOM", definition: text };
    }

    const code = normalizeCrsCode(text);
    if (code === null) {
        throw new CrsError(`"${text}" is not an EPSG code (expected something like EPSG:31370) nor a proj4/WKT definition.`);
    }
    const preset = CRS_PRESETS.find((candidate) => candidate.code === code);
    const definition = preset?.definition ?? extra_definitions[code];
    if (!definition) {
        throw new CrsError(
            `${code} is not built in. Paste its proj4 definition (from epsg.io, "PROJ.4" export) instead of the code.`
        );
    }
    assertDefinitionUsable(definition);
    return { code, definition };
}

/**
 * Check that proj4 can build a transform from a definition.
 *
 * @param {string} definition — proj4 string or WKT
 * @throws {CrsError} when proj4 rejects it
 */
function assertDefinitionUsable(definition) {
    try {
        proj4(definition, CRS_PRESETS[0].definition);
    } catch (error) {
        throw new CrsError(`The coordinate system definition is not understood by proj4: ${error.message ?? error}`);
    }
}

/**
 * Reproject a source coordinate to WGS84 longitude/latitude (degrees).
 *
 * @param {number} source_x — easting or longitude in the source CRS units
 * @param {number} source_y — northing or latitude in the source CRS units
 * @param {string} source_definition — proj4 definition of the source CRS
 * @returns {{longitude: number, latitude: number}} WGS84 position in degrees
 * @throws {CrsError} when inputs are not finite or the result is off the globe
 */
export function toWgs84(source_x, source_y, source_definition) {
    if (!Number.isFinite(source_x) || !Number.isFinite(source_y)) {
        throw new CrsError(`Coordinates must be numbers (got x=${source_x}, y=${source_y}).`);
    }
    const [longitude, latitude] = proj4(source_definition, CRS_PRESETS[0].definition, [source_x, source_y]);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude) ||
        longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) {
        throw new CrsError(
            `x=${source_x}, y=${source_y} does not land on the globe in this coordinate system: ` +
            "check the CRS, or whether the X and Y columns are swapped."
        );
    }
    return { longitude, latitude };
}

/**
 * Reproject a WGS84 position (degrees) to a target CRS, for exports.
 *
 * @param {number} longitude — degrees, -180..180
 * @param {number} latitude — degrees, -90..90
 * @param {string} target_definition — proj4 definition of the target CRS
 * @returns {{x: number, y: number}} coordinate in the target CRS units
 * @throws {CrsError} when inputs are out of range or the projection fails
 */
export function fromWgs84(longitude, latitude, target_definition) {
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude) ||
        longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) {
        throw new CrsError(`Invalid WGS84 position (longitude=${longitude}, latitude=${latitude}).`);
    }
    const [x, y] = proj4(CRS_PRESETS[0].definition, target_definition, [longitude, latitude]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new CrsError(`The position ${longitude}, ${latitude} cannot be expressed in the target coordinate system.`);
    }
    return { x, y };
}

/**
 * Suggest which preset CRS a set of coordinates is expressed in, by value ranges.
 *
 * Every point must fall within a preset's bounds for that preset to be a
 * candidate. Candidates are ordered from the narrowest bounds (most specific)
 * to the widest, so Belgian systems come before UTM and Pseudo-Mercator.
 * Also flags the common mistake of latitude in X and longitude in Y.
 *
 * @param {Array<{x: number, y: number}>} sample_points — coordinates read from the file
 * @returns {{candidates: string[], suggestion: string|null, axesProbablySwapped: boolean}}
 *   candidate EPSG codes, the first one as suggestion (null when none fits),
 *   and whether swapping X and Y would make WGS84 fit a Belgian extent
 */
export function guessCrs(sample_points) {
    const finite_points = sample_points.filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
    if (finite_points.length === 0) {
        return { candidates: [], suggestion: null, axesProbablySwapped: false };
    }

    const fits = (bounds, x_key, y_key) => finite_points.every((point) =>
        point[x_key] >= bounds.min_x && point[x_key] <= bounds.max_x &&
        point[y_key] >= bounds.min_y && point[y_key] <= bounds.max_y);
    const area = (bounds) => (bounds.max_x - bounds.min_x) * (bounds.max_y - bounds.min_y);

    // WGS84 is listed first among presets but its bounds are tiny in numeric
    // terms, so sorting by area keeps it first for degree-sized values.
    const candidates = CRS_PRESETS
        .filter((preset) => fits(preset.bounds, "x", "y"))
        .sort((first, second) => area(first.bounds) - area(second.bounds))
        .map((preset) => preset.code);

    // Belgium and surroundings: longitude 2..7, latitude 49..52.
    const belgian_degrees = { min_x: 2, max_x: 7, min_y: 49, max_y: 52 };
    const axes_probably_swapped = !fits(belgian_degrees, "x", "y") && fits(belgian_degrees, "y", "x");

    return { candidates, suggestion: candidates[0] ?? null, axesProbablySwapped: axes_probably_swapped };
}
