import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { decodeGpkgPoint, encodeGpkgPoint, GpkgGeometryError } from "../../server/logic/gpkgGeometry.js";

/** Build a WKB point/multipoint fragment. coordinates: array of numbers. */
function wkb(type, coordinates, little = true) {
    const bytes = new Uint8Array(5 + coordinates.length * 8);
    const view = new DataView(bytes.buffer);
    view.setUint8(0, little ? 1 : 0);
    view.setUint32(1, type, little);
    coordinates.forEach((value, index) => view.setFloat64(5 + index * 8, value, little));
    return bytes;
}

function multipoint(points, little = true) {
    const header = new Uint8Array(9);
    const view = new DataView(header.buffer);
    view.setUint8(0, little ? 1 : 0);
    view.setUint32(1, 4, little);
    view.setUint32(5, points.length, little);
    return concat([header, ...points]);
}

function concat(parts) {
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}

/** GPKG header: flags byte given explicitly, srs_id encoded per the flags' endianness. */
function gpkg(flags, srs_id, envelope_bytes, wkb_bytes) {
    const header = new Uint8Array(8);
    header[0] = 0x47;
    header[1] = 0x50;
    header[2] = 0;
    header[3] = flags;
    new DataView(header.buffer).setInt32(4, srs_id, (flags & 1) === 1);
    return concat([header, new Uint8Array(envelope_bytes), wkb_bytes]);
}

const throwsGeometryError = (blob, pattern) =>
    assert.throws(() => decodeGpkgPoint(blob), (error) => error instanceof GpkgGeometryError && (!pattern || pattern.test(error.message)));

describe("encode / decode round trip", () => {
    it("round-trips a 2D point", () => {
        const blob = encodeGpkgPoint({ x: 149000.123, y: 170000.456 }, 31370);
        assert.equal(blob.length, 8 + 5 + 16);
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 31370, empty: false, x: 149000.123, y: 170000.456, z: null });
    });

    it("round-trips a 3D point", () => {
        const blob = encodeGpkgPoint({ x: 4.35, y: 50.84, z: 12.5 }, 4326);
        assert.equal(blob.length, 8 + 5 + 24);
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 4326, empty: false, x: 4.35, y: 50.84, z: 12.5 });
    });

    it("round-trips negative srs, zero and negative coordinates", () => {
        assert.deepEqual(decodeGpkgPoint(encodeGpkgPoint({ x: -1.5, y: 0, z: 0 }, -1)), { srsId: -1, empty: false, x: -1.5, y: 0, z: 0 });
    });

    it("treats z null/undefined as 2D", () => {
        assert.equal(encodeGpkgPoint({ x: 1, y: 2, z: null }, 1).length, 8 + 5 + 16);
        assert.equal(encodeGpkgPoint({ x: 1, y: 2, z: undefined }, 1).length, 8 + 5 + 16);
    });

    it("writes the documented header bytes", () => {
        const blob = encodeGpkgPoint({ x: 1, y: 2, z: 3 }, 3812);
        assert.deepEqual([...blob.slice(0, 4)], [0x47, 0x50, 0, 1]);
        assert.equal(new DataView(blob.buffer).getUint32(9, true), 1001);
    });

    it("refuses non-finite coordinates and non-integer srs", () => {
        for (const point of [{ x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: 1, y: 2, z: NaN }, { x: 1, y: 2, z: Infinity }]) {
            assert.throws(() => encodeGpkgPoint(point, 1), GpkgGeometryError);
        }
        for (const srs of [1.5, "4326", NaN, null, undefined]) {
            assert.throws(() => encodeGpkgPoint({ x: 1, y: 2 }, srs), GpkgGeometryError);
        }
    });
});

describe("decodeGpkgPoint on hand-built blobs", () => {
    it("reads a big-endian header and big-endian WKB", () => {
        const blob = gpkg(0x00, 31370, [], wkb(1, [10.5, 20.25], false));
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 31370, empty: false, x: 10.5, y: 20.25, z: null });
    });

    it("handles a big-endian header with little-endian WKB (independent byte orders)", () => {
        const blob = gpkg(0x00, 4326, [], wkb(1, [1, 2], true));
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 4326, empty: false, x: 1, y: 2, z: null });
    });

    for (const [indicator, size] of [[1, 32], [2, 48], [3, 48], [4, 64]]) {
        it(`skips an envelope of indicator ${indicator} (${size} bytes)`, () => {
            const blob = gpkg(0x01 | (indicator << 1), 3812, new Array(size).fill(0xab), wkb(1, [7, 8]));
            assert.deepEqual(decodeGpkgPoint(blob), { srsId: 3812, empty: false, x: 7, y: 8, z: null });
        });
    }

    it("refuses envelope indicators 5-7", () => {
        for (const indicator of [5, 6, 7]) {
            throwsGeometryError(gpkg(0x01 | (indicator << 1), 1, [], wkb(1, [1, 2])), /envelope indicator/);
        }
    });

    it("returns empty when the empty flag is set and there is no WKB", () => {
        assert.deepEqual(decodeGpkgPoint(gpkg(0x11, 4326, [], [])), { srsId: 4326, empty: true, x: null, y: null, z: null });
    });

    it("returns empty when the empty flag is set even if WKB holds coordinates", () => {
        assert.equal(decodeGpkgPoint(gpkg(0x11, 4326, [], wkb(1, [1, 2]))).empty, true);
    });

    it("returns empty for a NaN point", () => {
        const result = decodeGpkgPoint(gpkg(0x01, 4326, [], wkb(1, [NaN, NaN])));
        assert.deepEqual(result, { srsId: 4326, empty: true, x: null, y: null, z: null });
    });

    it("keeps a point with only one NaN coordinate as non-empty", () => {
        const result = decodeGpkgPoint(gpkg(0x01, 4326, [], wkb(1, [NaN, 2])));
        assert.equal(result.empty, false);
        assert.ok(Number.isNaN(result.x));
    });

    it("reads an EWKB Z point (0x80000001)", () => {
        const blob = gpkg(0x01, 4326, [], wkb(0x80000001, [1, 2, 3]));
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 4326, empty: false, x: 1, y: 2, z: 3 });
    });

    it("reads an EWKB M point without exposing m (0x40000001)", () => {
        const blob = gpkg(0x01, 4326, [], wkb(0x40000001, [1, 2, 99]));
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 4326, empty: false, x: 1, y: 2, z: null });
    });

    it("reads ISO PointZ 1001, PointM 2001 and PointZM 3001", () => {
        assert.equal(decodeGpkgPoint(gpkg(0x01, 1, [], wkb(1001, [1, 2, 3]))).z, 3);
        assert.deepEqual(decodeGpkgPoint(gpkg(0x01, 1, [], wkb(2001, [1, 2, 99]))), { srsId: 1, empty: false, x: 1, y: 2, z: null });
        assert.deepEqual(decodeGpkgPoint(gpkg(0x01, 1, [], wkb(3001, [1, 2, 3, 99]))), { srsId: 1, empty: false, x: 1, y: 2, z: 3 });
    });

    it("maps a NaN z to null", () => {
        assert.equal(decodeGpkgPoint(gpkg(0x01, 1, [], wkb(1001, [1, 2, NaN]))).z, null);
    });

    it("accepts a MultiPoint with exactly one point", () => {
        const blob = gpkg(0x01, 4326, [], multipoint([wkb(1, [5, 6])]));
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 4326, empty: false, x: 5, y: 6, z: null });
    });

    it("accepts a big-endian MultiPoint Z with one point", () => {
        const blob = gpkg(0x00, 4326, [], multipoint([wkb(1001, [5, 6, 7], false)], false));
        assert.deepEqual(decodeGpkgPoint(blob), { srsId: 4326, empty: false, x: 5, y: 6, z: 7 });
    });

    it("refuses a MultiPoint with two points", () => {
        throwsGeometryError(gpkg(0x01, 4326, [], multipoint([wkb(1, [1, 2]), wkb(1, [3, 4])])), /2 points/);
    });

    it("refuses an empty MultiPoint (0 points)", () => {
        throwsGeometryError(gpkg(0x01, 4326, [], multipoint([])), /0 points/);
    });

    it("refuses nested multi-geometries", () => {
        throwsGeometryError(gpkg(0x01, 4326, [], multipoint([multipoint([wkb(1, [1, 2])])])), /Nested/);
    });

    it("refuses LineString, Polygon and other types by name", () => {
        throwsGeometryError(gpkg(0x01, 1, [], wkb(2, [0, 0, 1, 1])), /LineString/);
        throwsGeometryError(gpkg(0x01, 1, [], wkb(3, [0, 0])), /Polygon/);
        throwsGeometryError(gpkg(0x01, 1, [], wkb(1003, [0, 0])), /Polygon/);
        throwsGeometryError(gpkg(0x01, 1, [], wkb(6, [0, 0])), /MultiPolygon/);
        throwsGeometryError(gpkg(0x01, 1, [], wkb(99, [0, 0])), /type 99/);
    });

    it("refuses an unknown dimension code", () => {
        throwsGeometryError(gpkg(0x01, 1, [], wkb(4001, [1, 2])), /Unknown WKB/);
    });

    it("refuses an invalid WKB byte order", () => {
        const bad = wkb(1, [1, 2]);
        bad[0] = 2;
        throwsGeometryError(gpkg(0x01, 1, [], bad), /byte order/);
    });

    it("refuses the extended flag", () => {
        throwsGeometryError(gpkg(0x21, 1, [], wkb(1, [1, 2])), /Extended/);
    });

    it("refuses an unsupported version", () => {
        const blob = gpkg(0x01, 1, [], wkb(1, [1, 2]));
        blob[2] = 1;
        throwsGeometryError(blob, /version/);
    });

    it("refuses bad magic bytes", () => {
        const blob = gpkg(0x01, 1, [], wkb(1, [1, 2]));
        blob[0] = 0x58;
        throwsGeometryError(blob, /magic/);
        const blob2 = gpkg(0x01, 1, [], wkb(1, [1, 2]));
        blob2[1] = 0x51;
        throwsGeometryError(blob2, /magic/);
    });

    it("refuses blobs shorter than the 8-byte header", () => {
        throwsGeometryError(new Uint8Array([0x47, 0x50, 0, 1, 0, 0, 0]), /magic/);
        throwsGeometryError(new Uint8Array(0), /magic/);
    });

    it("refuses truncated WKB at every cut point", () => {
        const full = encodeGpkgPoint({ x: 1, y: 2, z: 3 }, 4326);
        for (let length = 8; length < full.length; length++) {
            throwsGeometryError(full.slice(0, length), /truncated/);
        }
    });

    it("refuses a truncated multipoint header and truncated inner point", () => {
        const full = gpkg(0x01, 1, [], multipoint([wkb(1, [1, 2])]));
        for (let length = 8 + 5; length < full.length; length++) {
            throwsGeometryError(full.slice(0, length), /truncated/);
        }
    });

    it("refuses an envelope that runs past the end of the blob", () => {
        throwsGeometryError(gpkg(0x03, 1, new Array(32).fill(0), new Uint8Array(0)), /truncated/);
    });

    it("refuses non-Uint8Array values", () => {
        for (const value of [null, undefined, "GP", [0x47, 0x50], {}, 42, new ArrayBuffer(16)]) {
            throwsGeometryError(value, /binary/);
        }
    });

    it("decodes a Buffer and a sub-view of a larger buffer", () => {
        const blob = encodeGpkgPoint({ x: 1, y: 2 }, 4326);
        const padded = new Uint8Array(blob.length + 6);
        padded.set(blob, 3);
        const view = padded.subarray(3, 3 + blob.length);
        assert.equal(decodeGpkgPoint(view).x, 1);
        assert.equal(decodeGpkgPoint(Buffer.from(blob)).y, 2);
    });
});
