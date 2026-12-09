import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    normalizeCellValue, normalizeHeaders, guessCoordinateColumns, parseNumber, inferColumnType,
    validateCoordinateMapping, describeColumns, buildPoints,
} from "../../server/logic/excelMapping.js";
import { CRS_PRESETS } from "../../server/logic/crs.js";

const LAMBERT_72 = CRS_PRESETS.find((preset) => preset.code === "EPSG:31370").definition;

describe("normalizeCellValue", () => {
    const cases = [
        ["null", null, null],
        ["undefined", undefined, null],
        ["number", 12.5, 12.5],
        ["zero", 0, 0],
        ["NaN", NaN, null],
        ["Infinity", Infinity, null],
        ["text", "abc", "abc"],
        ["text keeps inner spacing", "  a b ", "  a b "],
        ["blank text", "   ", null],
        ["empty text", "", null],
        ["true", true, true],
        ["false", false, false],
        ["formula with numeric result", { formula: "A1+1", result: 5 }, 5],
        ["formula with text result", { formula: "A1&B1", result: "xy" }, "xy"],
        ["formula without result", { formula: "A1+1" }, null],
        ["formula with error result", { formula: "1/0", result: { error: "#DIV/0!" } }, null],
        ["error cell", { error: "#N/A" }, null],
        ["rich text", { richText: [{ text: "Hel" }, { text: "lo" }, {}] }, "Hello"],
        ["hyperlink", { text: "site", hyperlink: "https://example.org" }, "site"],
        ["Date", new Date("2024-03-05T10:20:30.000Z"), "2024-03-05T10:20:30.000Z"],
        ["invalid Date", new Date("nope"), null],
        ["unknown object", { foo: 1 }, null],
        ["function", () => 1, null],
    ];
    for (const [label, input, expected] of cases) {
        it(`handles ${label}`, () => {
            assert.equal(normalizeCellValue(input), expected);
        });
    }
});

describe("normalizeHeaders", () => {
    it("trims and collapses whitespace", () => {
        assert.deepEqual(normalizeHeaders(["  Nom   du  point "]), ["Nom du point"]);
    });

    it("names empty headers by 1-based position", () => {
        assert.deepEqual(normalizeHeaders(["A", null, "", "  "]), ["A", "Column 2", "Column 3", "Column 4"]);
    });

    it("suffixes duplicates case-insensitively", () => {
        assert.deepEqual(normalizeHeaders(["X", "x", "X", "Y"]), ["X", "x (2)", "X (3)", "Y"]);
    });

    it("avoids colliding with an already-suffixed name", () => {
        assert.deepEqual(normalizeHeaders(["a", "a (2)", "a"]), ["a", "a (2)", "a (3)"]);
    });

    it("stringifies numbers and keeps length", () => {
        assert.deepEqual(normalizeHeaders([1, 2.5, true]), ["1", "2.5", "true"]);
        assert.deepEqual(normalizeHeaders([]), []);
    });

    it("accepts exceljs shapes", () => {
        assert.deepEqual(normalizeHeaders([{ richText: [{ text: "Ha" }, { text: "ut" }] }]), ["Haut"]);
    });

    it("an empty header colliding with a literal 'Column 2' gets a suffix", () => {
        assert.deepEqual(normalizeHeaders(["Column 2", null]), ["Column 2", "Column 2 (2)"]);
    });
});

describe("guessCoordinateColumns", () => {
    const cases = [
        ["plain x y z", ["Nom", "X", "Y", "Z"], { x: "X", y: "Y", z: "Z" }],
        ["lowercase", ["x", "y", "z"], { x: "x", y: "y", z: "z" }],
        ["French", ["Nom", "Est", "Nord", "Altitude"], { x: "Est", y: "Nord", z: "Altitude" }],
        ["French with accents and units", ["Coordonnée X (m)", "Coordonnée Y (m)", "Cote"], { x: "Coordonnée X (m)", y: "Coordonnée Y (m)", z: "Cote" }],
        ["English", ["easting", "northing", "elevation"], { x: "easting", y: "northing", z: "elevation" }],
        ["lon/lat", ["Longitude", "Latitude"], { x: "Longitude", y: "Latitude", z: null }],
        ["lng/lat/alt", ["lng", "lat", "alt"], { x: "lng", y: "lat", z: "alt" }],
        ["X Lambert", ["X_Lambert", "Y_Lambert", "Z_TAW"], { x: "X_Lambert", y: "Y_Lambert", z: "Z_TAW" }],
        ["no coordinates", ["Nom", "Description"], { x: null, y: null, z: null }],
        ["empty", [], { x: null, y: null, z: null }],
        ["no z", ["X", "Y", "Nom"], { x: "X", y: "Y", z: null }],
    ];
    for (const [label, headers, expected] of cases) {
        it(`finds ${label}`, () => {
            assert.deepEqual(guessCoordinateColumns(headers), expected);
        });
    }

    it("prefers the first matching header and never reuses one", () => {
        const result = guessCoordinateColumns(["X", "x (2)", "Y"]);
        assert.equal(result.x, "X");
        assert.equal(result.y, "Y");
    });
});

describe("parseNumber", () => {
    const cases = [
        [12, 12],
        [-3.5, -3.5],
        [0, 0],
        ["150000", 150000],
        ["150000.5", 150000.5],
        ["150000,5", 150000.5],
        ["  42 ", 42],
        ["+42", 42],
        ["-42,5", -42.5],
        ["150 000,5", 150000.5],
        ["150\u00a0000,5", 150000.5],
        ["150\u202f000,5", 150000.5],
        ["150'000.5", 150000.5],
        ["1.234.567,8", 1234567.8],
        ["1,234,567.8", 1234567.8],
        ["1,234,567", 1234567],
        ["1.234.567", 1234567],
        ["1,234", 1.234],
        ["1.234", 1.234],
        [".5", 0.5],
        [",5", 0.5],
        ["007", 7],
    ];
    for (const [input, expected] of cases) {
        it(`parses ${JSON.stringify(input)} as ${expected}`, () => {
            assert.equal(parseNumber(input), expected);
        });
    }

    for (const input of ["", "   ", "abc", "12abc", "1e5", "--1", "1-2", "-", ".", ",", "..", "1,5 m", "0x10", null, undefined, true, {}, [], NaN, Infinity, "Infinity", "NaN"]) {
        it(`returns null for ${JSON.stringify(input)}`, () => {
            assert.equal(parseNumber(input), null);
        });
    }
});

describe("inferColumnType", () => {
    const cases = [
        ["empty list", [], "text"],
        ["only nulls", [null, null], "text"],
        ["numbers with gaps", [1, null, 2.5], "number"],
        ["booleans", [true, false, null], "boolean"],
        ["ISO dates", ["2024-01-02", "2024-01-02T10:00:00Z", "2024-01-02T10:00:00.123+01:00"], "date"],
        ["mixed number and text", [1, "a"], "text"],
        ["mixed boolean and number", [true, 1], "text"],
        ["numeric strings stay text", ["1", "2"], "text"],
        ["non-ISO date", ["02/01/2024"], "text"],
        ["date mixed with text", ["2024-01-02", "hello"], "text"],
    ];
    for (const [label, values, expected] of cases) {
        it(`infers ${expected} for ${label}`, () => {
            assert.equal(inferColumnType(values), expected);
        });
    }
});

describe("validateCoordinateMapping", () => {
    const headers = ["Nom", "X", "Y", "Z"];

    it("accepts a valid mapping with and without z", () => {
        assert.deepEqual(validateCoordinateMapping(headers, { x: "X", y: "Y", z: "Z" }), []);
        assert.deepEqual(validateCoordinateMapping(headers, { x: "X", y: "Y", z: null }), []);
        assert.deepEqual(validateCoordinateMapping(headers, { x: "X", y: "Y" }), []);
    });

    it("asks for missing X and Y", () => {
        assert.deepEqual(validateCoordinateMapping(headers, { x: null, y: null }), [
            "Choose the column holding X.",
            "Choose the column holding Y.",
        ]);
    });

    it("reports unknown columns", () => {
        const problems = validateCoordinateMapping(headers, { x: "Foo", y: "Y", z: "Bar" });
        assert.equal(problems.length, 2);
        assert.match(problems[0], /"Foo" chosen for X does not exist/);
        assert.match(problems[1], /"Bar" chosen for Z does not exist/);
    });

    it("refuses one column for two axes", () => {
        assert.deepEqual(validateCoordinateMapping(headers, { x: "X", y: "X" }), ["The same column cannot be used for two axes."]);
        assert.deepEqual(validateCoordinateMapping(headers, { x: "X", y: "Y", z: "Y" }), ["The same column cannot be used for two axes."]);
    });
});

describe("describeColumns", () => {
    it("assigns roles and types", () => {
        const headers = ["Nom", "X", "Y", "Z", "Date", "Vide"];
        const records = [
            { Nom: "a", X: "1", Y: "2", Z: 3, Date: "2024-01-01", Vide: null },
            { Nom: "b", X: "1", Y: "2", Z: 3, Date: "2024-01-02" },
        ];
        assert.deepEqual(describeColumns(headers, records, { x: "X", y: "Y", z: "Z" }), [
            { name: "Nom", type: "text", role: null },
            { name: "X", type: "number", role: "x" },
            { name: "Y", type: "number", role: "y" },
            { name: "Z", type: "number", role: "z" },
            { name: "Date", type: "date", role: null },
            { name: "Vide", type: "text", role: null },
        ]);
    });

    it("works without a z mapping", () => {
        const result = describeColumns(["X", "Y", "N"], [{ X: 1, Y: 2, N: 5 }], { x: "X", y: "Y" });
        assert.deepEqual(result.map((column) => column.role), ["x", "y", null]);
        assert.equal(result[2].type, "number");
    });
});

describe("buildPoints", () => {
    const mapping = { x: "X", y: "Y", z: "Z" };

    it("builds a point with attributes excluding coordinate columns", () => {
        const { points, errors } = buildPoints(
            [{ rowNumber: 2, record: { Nom: "P1", X: 149000, Y: "170000", Z: "12,5", Note: null } }],
            mapping, LAMBERT_72
        );
        assert.deepEqual(errors, []);
        assert.equal(points.length, 1);
        const point = points[0];
        assert.equal(point.rowNumber, 2);
        assert.equal(point.sourceX, 149000);
        assert.equal(point.sourceY, 170000);
        assert.equal(point.sourceZ, 12.5);
        assert.equal(point.height, 12.5);
        assert.ok(Math.abs(point.longitude - 4.3546) < 5e-5);
        assert.ok(Math.abs(point.latitude - 50.8404) < 5e-5);
        assert.deepEqual(point.attributes, { Nom: "P1", Note: null });
    });

    it("skips fully empty rows silently", () => {
        const { points, errors } = buildPoints([
            { rowNumber: 2, record: { X: null, Y: null, Z: null, Nom: null } },
            { rowNumber: 3, record: {} },
            { rowNumber: 4, record: { X: 149000, Y: 170000, Z: null } },
        ], mapping, LAMBERT_72);
        assert.deepEqual(errors, []);
        assert.deepEqual(points.map((point) => point.rowNumber), [4]);
        assert.equal(points[0].sourceZ, null);
        assert.equal(points[0].height, null);
    });

    it("reports a row with a missing or non-numeric coordinate with its row number", () => {
        const { points, errors } = buildPoints([
            { rowNumber: 5, record: { X: "abc", Y: 1, Nom: "bad" } },
            { rowNumber: 6, record: { X: 149000, Y: null, Nom: "bad" } },
            { rowNumber: 7, record: { X: null, Y: null, Nom: "only name" } },
        ], mapping, LAMBERT_72);
        assert.deepEqual(points, []);
        assert.deepEqual(errors.map((error) => error.rowNumber), [5, 6, 7]);
        assert.match(errors[0].message, /X="abc"/);
    });

    it("reports a non-numeric Z but accepts an empty Z", () => {
        const { points, errors } = buildPoints([
            { rowNumber: 2, record: { X: 149000, Y: 170000, Z: "high" } },
            { rowNumber: 3, record: { X: 149000, Y: 170000, Z: null } },
        ], mapping, LAMBERT_72);
        assert.deepEqual(errors, [{ rowNumber: 2, message: 'Z "high" is not a number.' }]);
        assert.deepEqual(points.map((point) => point.rowNumber), [3]);
    });

    it("reports a row that does not land on the globe and keeps the others", () => {
        const wgs84 = CRS_PRESETS[0].definition;
        const { points, errors } = buildPoints([
            { rowNumber: 2, record: { X: 4.35, Y: 50.84 } },
            { rowNumber: 3, record: { X: 4.35, Y: 5000 } },
        ], { x: "X", y: "Y" }, wgs84);
        assert.deepEqual(points.map((point) => point.rowNumber), [2]);
        assert.equal(errors.length, 1);
        assert.equal(errors[0].rowNumber, 3);
        assert.match(errors[0].message, /globe/);
    });

    it("ignores z entirely when the mapping has no z", () => {
        const { points } = buildPoints([{ rowNumber: 2, record: { X: 149000, Y: 170000, Z: "junk" } }], { x: "X", y: "Y" }, LAMBERT_72);
        assert.equal(points.length, 1);
        assert.equal(points[0].sourceZ, null);
        assert.deepEqual(points[0].attributes, { Z: "junk" });
    });

    it("returns empty results for no rows", () => {
        assert.deepEqual(buildPoints([], mapping, LAMBERT_72), { points: [], errors: [] });
    });
});
