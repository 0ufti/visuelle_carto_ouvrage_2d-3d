/**
 * Encode and decode GeoPackage binary geometries (GPKG header + WKB) for points.
 *
 * Spec: OGC GeoPackage 1.3, §2.1.3 "GeoPackageBinary". Only Point (2D, Z, M,
 * ZM) and a MultiPoint holding exactly one point are accepted; lines and
 * polygons are refused with a clear message (out of scope for version 0.1).
 */

const WKB_TYPE_NAMES = {
    1: "Point", 2: "LineString", 3: "Polygon", 4: "MultiPoint",
    5: "MultiLineString", 6: "MultiPolygon", 7: "GeometryCollection",
};

/** Envelope size in bytes for each envelope indicator value (flags bits 1-3). */
const ENVELOPE_BYTES = { 0: 0, 1: 32, 2: 48, 3: 48, 4: 64 };

/** Raised when a geometry blob is malformed or is not a point. */
export class GpkgGeometryError extends Error {
    /** @param {string} message — what is wrong with the geometry */
    constructor(message) {
        super(message);
        this.name = "GpkgGeometryError";
    }
}

/**
 * Read a WKB point (or single-point MultiPoint) at an offset.
 *
 * @param {DataView} view — view over the whole blob
 * @param {number} offset — byte offset where the WKB starts
 * @param {number} depth — nesting level, to refuse deep recursion in crafted blobs
 * @returns {{x: number, y: number, z: number|null, empty: boolean}}
 * @throws {GpkgGeometryError} when the WKB is truncated, unknown or not a point
 */
function readWkbPoint(view, offset, depth) {
    if (depth > 1) {
        throw new GpkgGeometryError("Nested multi-geometries are not supported.");
    }
    if (offset + 5 > view.byteLength) {
        throw new GpkgGeometryError("Geometry is truncated (no WKB header).");
    }
    const byte_order = view.getUint8(offset);
    if (byte_order !== 0 && byte_order !== 1) {
        throw new GpkgGeometryError(`Invalid WKB byte order ${byte_order}.`);
    }
    const little_endian = byte_order === 1;
    const raw_type = view.getUint32(offset + 1, little_endian);

    // ISO WKB encodes dimensions as +1000 (Z), +2000 (M), +3000 (ZM); EWKB
    // (PostGIS) uses high bits instead. Both appear in files in the wild.
    let has_z = (raw_type & 0x80000000) !== 0;
    let has_m = (raw_type & 0x40000000) !== 0;
    let base_type = raw_type & 0x0fffffff;
    const dimension_code = Math.floor(base_type / 1000);
    base_type %= 1000;
    if (dimension_code === 1 || dimension_code === 3) has_z = true;
    if (dimension_code === 2 || dimension_code === 3) has_m = true;
    if (dimension_code > 3) {
        throw new GpkgGeometryError(`Unknown WKB geometry type ${raw_type}.`);
    }

    if (base_type === 4) {
        if (offset + 9 > view.byteLength) {
            throw new GpkgGeometryError("MultiPoint is truncated.");
        }
        const point_count = view.getUint32(offset + 5, little_endian);
        if (point_count !== 1) {
            throw new GpkgGeometryError(`MultiPoint with ${point_count} points: only single points can be imported.`);
        }
        return readWkbPoint(view, offset + 9, depth + 1);
    }
    if (base_type !== 1) {
        const type_name = WKB_TYPE_NAMES[base_type] ?? `type ${base_type}`;
        throw new GpkgGeometryError(`${type_name} geometries are not supported yet: only points can be imported.`);
    }

    const coordinate_count = 2 + (has_z ? 1 : 0) + (has_m ? 1 : 0);
    if (offset + 5 + coordinate_count * 8 > view.byteLength) {
        throw new GpkgGeometryError("Point is truncated.");
    }
    const x = view.getFloat64(offset + 5, little_endian);
    const y = view.getFloat64(offset + 13, little_endian);
    const z = has_z ? view.getFloat64(offset + 21, little_endian) : null;
    // WKB encodes an empty point as NaN coordinates.
    const empty = Number.isNaN(x) && Number.isNaN(y);
    return { x, y, z: z === null || Number.isNaN(z) ? null : z, empty };
}

/**
 * Decode a GeoPackage geometry blob holding a point.
 *
 * @param {Uint8Array} blob — value of the geometry column
 * @returns {{srsId: number, empty: boolean, x: number|null, y: number|null, z: number|null}}
 *   SRS id from the header; coordinates are null when the geometry is empty
 * @throws {GpkgGeometryError} when the blob is not a valid GPKG point geometry
 */
export function decodeGpkgPoint(blob) {
    if (!(blob instanceof Uint8Array)) {
        throw new GpkgGeometryError("Geometry value is not binary data.");
    }
    if (blob.byteLength < 8 || blob[0] !== 0x47 || blob[1] !== 0x50) {
        throw new GpkgGeometryError("Geometry does not start with the GeoPackage magic bytes \"GP\".");
    }
    if (blob[2] !== 0) {
        throw new GpkgGeometryError(`Unsupported GeoPackage geometry version ${blob[2]}.`);
    }
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const flags = blob[3];
    const header_little_endian = (flags & 0x01) === 1;
    const envelope_indicator = (flags >> 1) & 0x07;
    const is_empty_flag = (flags & 0x10) !== 0;
    const is_extended = (flags & 0x20) !== 0;
    if (is_extended) {
        throw new GpkgGeometryError("Extended GeoPackage geometry types are not supported.");
    }
    if (!(envelope_indicator in ENVELOPE_BYTES)) {
        throw new GpkgGeometryError(`Invalid envelope indicator ${envelope_indicator}.`);
    }
    const srs_id = view.getInt32(4, header_little_endian);
    const wkb_offset = 8 + ENVELOPE_BYTES[envelope_indicator];

    if (is_empty_flag && wkb_offset >= blob.byteLength) {
        return { srsId: srs_id, empty: true, x: null, y: null, z: null };
    }
    const point = readWkbPoint(view, wkb_offset, 0);
    if (point.empty || is_empty_flag) {
        return { srsId: srs_id, empty: true, x: null, y: null, z: null };
    }
    return { srsId: srs_id, empty: false, x: point.x, y: point.y, z: point.z };
}

/**
 * Encode a point as a GeoPackage geometry blob (little-endian, no envelope).
 *
 * Writes an ISO WKB "Point" or "Point Z" (type 1001) depending on z.
 *
 * @param {{x: number, y: number, z?: number|null}} point — coordinates in the layer's CRS
 * @param {number} srs_id — srs_id from gpkg_spatial_ref_sys
 * @returns {Uint8Array} blob ready to insert in the geometry column
 * @throws {GpkgGeometryError} when a coordinate is not finite or srs_id is not an integer
 */
export function encodeGpkgPoint(point, srs_id) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new GpkgGeometryError(`Cannot encode a point with x=${point.x}, y=${point.y}.`);
    }
    const has_z = point.z !== null && point.z !== undefined;
    if (has_z && !Number.isFinite(point.z)) {
        throw new GpkgGeometryError(`Cannot encode a point with z=${point.z}.`);
    }
    if (!Number.isInteger(srs_id)) {
        throw new GpkgGeometryError(`srs_id must be an integer (got ${srs_id}).`);
    }
    const wkb_length = 5 + (has_z ? 24 : 16);
    const blob = new Uint8Array(8 + wkb_length);
    const view = new DataView(blob.buffer);
    blob[0] = 0x47; // "G"
    blob[1] = 0x50; // "P"
    blob[2] = 0;    // version 1 is encoded as 0
    blob[3] = 0x01; // little-endian header, no envelope, not empty, standard type
    view.setInt32(4, srs_id, true);
    view.setUint8(8, 1);
    view.setUint32(9, has_z ? 1001 : 1, true);
    view.setFloat64(13, point.x, true);
    view.setFloat64(21, point.y, true);
    if (has_z) {
        view.setFloat64(29, point.z, true);
    }
    return blob;
}
