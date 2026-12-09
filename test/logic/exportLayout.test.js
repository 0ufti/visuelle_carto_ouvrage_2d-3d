import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    coordinatesForExport, spreadsheetColumns, buildSheetLayout, buildGpkgLayout,
} from "../../server/logic/exportLayout.js";
import { resolveCrs, toWgs84, fromWgs84 } from "../../server/logic/crs.js";

const LAMBERT = resolveCrs("EPSG:31370");
const WGS84 = resolveCrs("EPSG:4326");
const wgs = toWgs84(149000.123456789, 170000.987654321, LAMBERT.definition);
const point = {
    longitude: wgs.longitude, latitude: wgs.latitude,
    sourceX: 149000.123456789, sourceY: 170000.987654321, sourceZ: 12.5, height: 12.5,
    attributes: {},
};

describe("coordinatesForExport", () => {
    it("writes the stored source values exactly when the CRS is the same", () => {
        assert.deepEqual(coordinatesForExport(point, "EPSG:31370", LAMBERT), {
            x: 149000.123456789, y: 170000.987654321, z: 12.5,
        });
    });

    it("recognises code spelling variants of the same CRS", () => {
        for (const spelling of ["31370", "epsg:31370", "EPSG::31370", " EPSG:31370 ", "urn:ogc:def:crs:EPSG::31370"]) {
            const result = coordinatesForExport(point, spelling, LAMBERT);
            assert.equal(result.x, 149000.123456789, spelling);
            assert.equal(result.y, 170000.987654321, spelling);
        }
    });

    it("reprojects from the stored WGS84 position when the CRS differs", () => {
        const result = coordinatesForExport(point, "EPSG:31370", WGS84);
        assert.equal(result.x, point.longitude);
        assert.equal(result.y, point.latitude);
        assert.equal(result.z, 12.5);
        const other = coordinatesForExport({ ...point, sourceX: 0, sourceY: 0 }, "EPSG:4326", LAMBERT);
        const expected = fromWgs84(point.longitude, point.latitude, LAMBERT.definition);
        assert.equal(other.x, expected.x);
        assert.equal(other.y, expected.y);
    });

    it("falls back from sourceZ to height, then null", () => {
        assert.equal(coordinatesForExport({ ...point, sourceZ: null, height: 3 }, "31370", LAMBERT).z, 3);
        assert.equal(coordinatesForExport({ ...point, sourceZ: null, height: null }, "31370", LAMBERT).z, null);
        assert.equal(coordinatesForExport({ ...point, sourceZ: undefined, height: undefined }, "31370", LAMBERT).z, null);
        assert.equal(coordinatesForExport({ ...point, sourceZ: 0, height: 5 }, "31370", LAMBERT).z, 0);
    });

    it("compares CUSTOM definitions by trimmed text", () => {
        const definition = "+proj=longlat +datum=WGS84 +no_defs";
        const target = resolveCrs(`  ${definition} `);
        assert.equal(target.code, "CUSTOM");
        const same = coordinatesForExport({ ...point, sourceX: 99, sourceY: 98 }, definition, target);
        assert.deepEqual(same, { x: 99, y: 98, z: 12.5 });
        // A CUSTOM target never matches an EPSG source code, even if equivalent.
        const reprojected = coordinatesForExport({ ...point, sourceX: 99, sourceY: 98 }, "EPSG:4326", target);
        assert.equal(reprojected.x, point.longitude);
    });
});

describe("spreadsheetColumns", () => {
    const xy = [
        { name: "East", type: "number", role: "x" },
        { name: "North", type: "number", role: "y" },
        { name: "label", type: "text", role: null },
    ];

    it("adds nothing when x and y roles exist and there is no z", () => {
        assert.deepEqual(spreadsheetColumns(xy, false), xy);
    });

    it("adds only Z in front when x and y exist but has_z is set", () => {
        assert.deepEqual(spreadsheetColumns(xy, true).map((c) => c.name), ["Z", "East", "North", "label"]);
    });

    it("adds nothing at all when x, y and z roles exist", () => {
        const all = [...xy, { name: "Alt", type: "number", role: "z" }];
        assert.deepEqual(spreadsheetColumns(all, true), all);
    });

    it("adds X and Y in front when roles are missing, and Z only with has_z", () => {
        const plain = [{ name: "label", type: "text", role: null }];
        assert.deepEqual(spreadsheetColumns(plain, false), [
            { name: "X", type: "number", role: "x" },
            { name: "Y", type: "number", role: "y" },
            plain[0],
        ]);
        assert.deepEqual(spreadsheetColumns(plain, true).map((c) => c.name), ["X", "Y", "Z", "label"]);
    });

    it("picks unique names when X is already an attribute, case-insensitively", () => {
        const clash = [
            { name: "x", type: "text", role: null },
            { name: "Y_2", type: "text", role: null },
            { name: "Y", type: "text", role: null },
        ];
        const result = spreadsheetColumns(clash, false);
        assert.deepEqual(result.map((c) => c.name), ["X_2", "Y_3", "x", "Y_2", "Y"]);
        assert.deepEqual(result.slice(0, 2).map((c) => c.role), ["x", "y"]);
    });

    it("does not mutate its input", () => {
        const copy = structuredClone(xy);
        spreadsheetColumns(xy, true);
        assert.deepEqual(xy, copy);
    });
});

describe("buildSheetLayout", () => {
    const layer = {
        sourceCrs: "EPSG:31370",
        columns: [
            { name: "label", type: "text", role: null },
            { name: "X", type: "number", role: "x" },
            { name: "Y", type: "number", role: "y" },
            { name: "Z", type: "number", role: "z" },
            { name: "count", type: "number", role: null },
        ],
    };

    it("keeps the layer column order and writes coordinates in the role columns", () => {
        const points = [{ ...point, attributes: { label: "a", count: 2 } }];
        const result = buildSheetLayout(layer, points, LAMBERT);
        assert.deepEqual(result.headers, ["label", "X", "Y", "Z", "count"]);
        assert.deepEqual(result.rows, [["a", 149000.123456789, 170000.987654321, 12.5, 2]]);
    });

    it("sanitises formula-like text and leaves other values alone", () => {
        const points = [{ ...point, attributes: { label: "=HYPERLINK(\"x\")", count: -3 } }];
        const result = buildSheetLayout(layer, points, LAMBERT);
        assert.equal(result.rows[0][0], "'=HYPERLINK(\"x\")");
        assert.equal(result.rows[0][4], -3);
    });

    it("writes null for missing or undefined attributes", () => {
        const points = [{ ...point, attributes: { count: undefined } }];
        const row = buildSheetLayout(layer, points, LAMBERT).rows[0];
        assert.equal(row[0], null);
        assert.equal(row[4], null);
    });

    it("adds X/Y/Z columns for a layer without roles, Z only when a point has z", () => {
        const plain = { sourceCrs: "EPSG:31370", columns: [{ name: "label", type: "text", role: null }] };
        const with_z = buildSheetLayout(plain, [{ ...point, attributes: { label: "a" } }], LAMBERT);
        assert.deepEqual(with_z.headers, ["X", "Y", "Z", "label"]);
        assert.deepEqual(with_z.rows[0], [149000.123456789, 170000.987654321, 12.5, "a"]);
        const no_z = buildSheetLayout(plain, [{ ...point, sourceZ: null, height: null, attributes: {} }], LAMBERT);
        assert.deepEqual(no_z.headers, ["X", "Y", "label"]);
    });

    it("handles a layer without points", () => {
        assert.deepEqual(buildSheetLayout(layer, [], LAMBERT), { headers: ["label", "X", "Y", "Z", "count"], rows: [] });
    });

    it("reprojects when exporting to another CRS", () => {
        const points = [{ ...point, attributes: { label: "a", count: 1 } }];
        const result = buildSheetLayout(layer, points, WGS84);
        assert.equal(result.rows[0][1], point.longitude);
        assert.equal(result.rows[0][2], point.latitude);
    });
});

describe("buildGpkgLayout", () => {
    const layer = {
        sourceCrs: "EPSG:31370",
        columns: [
            { name: "X", type: "number", role: "x" },
            { name: "Y", type: "number", role: "y" },
            { name: "label", type: "text", role: null },
            { name: "ok", type: "boolean", role: null },
            { name: "when", type: "date", role: null },
            { name: "n", type: "number", role: null },
            { name: "FID", type: "text", role: null },
        ],
    };

    it("excludes role columns, maps SQL types and avoids reserved names", () => {
        const result = buildGpkgLayout(layer, [], LAMBERT);
        assert.deepEqual(result.columns, [
            { attribute: "label", columnName: "label", sqlType: "TEXT", type: "text" },
            { attribute: "ok", columnName: "ok", sqlType: "BOOLEAN", type: "boolean" },
            { attribute: "when", columnName: "when", sqlType: "TEXT", type: "date" },
            { attribute: "n", columnName: "n", sqlType: "REAL", type: "number" },
            { attribute: "FID", columnName: "FID_2", sqlType: "TEXT", type: "text" },
        ]);
        assert.deepEqual(result.features, []);
        assert.equal(result.extent, null);
        assert.equal(result.hasZ, false);
    });

    it("falls back to TEXT for an unknown column type", () => {
        const odd = { sourceCrs: "31370", columns: [{ name: "g", type: "geometry", role: null }] };
        assert.equal(buildGpkgLayout(odd, [], LAMBERT).columns[0].sqlType, "TEXT");
    });

    it("converts booleans to 1/0, keeps missing as null, and stringifies booleans in non-boolean columns", () => {
        const points = [
            { ...point, attributes: { label: "a", ok: true, when: "2024-01-01", n: 2, FID: true } },
            { ...point, attributes: { ok: false } },
        ];
        const { features } = buildGpkgLayout(layer, points, LAMBERT);
        assert.deepEqual(features[0].values, ["a", 1, "2024-01-01", 2, "true"]);
        assert.deepEqual(features[1].values, [null, 0, null, null, null]);
    });

    it("keeps a non-boolean value in a boolean column unchanged", () => {
        const { features } = buildGpkgLayout(layer, [{ ...point, attributes: { ok: "yes" } }], LAMBERT);
        assert.equal(features[0].values[1], "yes");
    });

    it("computes the extent over all features, with exact source coordinates", () => {
        const points = [
            { ...point, sourceX: 100, sourceY: 500, attributes: {} },
            { ...point, sourceX: 300, sourceY: 200, attributes: {} },
            { ...point, sourceX: 200, sourceY: 900, attributes: {} },
        ];
        const result = buildGpkgLayout(layer, points, LAMBERT);
        assert.deepEqual(result.extent, { minX: 100, minY: 200, maxX: 300, maxY: 900 });
        assert.deepEqual(result.features.map((f) => [f.x, f.y]), [[100, 500], [300, 200], [200, 900]]);
    });

    it("single-point extent is degenerate and hasZ follows the features", () => {
        const one = buildGpkgLayout(layer, [{ ...point, attributes: {} }], LAMBERT);
        assert.deepEqual(one.extent, { minX: point.sourceX, minY: point.sourceY, maxX: point.sourceX, maxY: point.sourceY });
        assert.equal(one.hasZ, true);
        assert.equal(one.features[0].z, 12.5);
        const flat = buildGpkgLayout(layer, [{ ...point, sourceZ: null, height: null, attributes: {} }], LAMBERT);
        assert.equal(flat.hasZ, false);
        const mixed = buildGpkgLayout(layer, [{ ...point, sourceZ: null, height: null, attributes: {} }, { ...point, attributes: {} }], LAMBERT);
        assert.equal(mixed.hasZ, true);
    });

    it("reprojects the extent when exporting to another CRS", () => {
        const result = buildGpkgLayout(layer, [{ ...point, attributes: {} }], WGS84);
        assert.equal(result.extent.minX, point.longitude);
        assert.equal(result.extent.maxY, point.latitude);
    });
});
