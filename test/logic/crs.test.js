import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    CRS_PRESETS, CrsError, normalizeCrsCode, resolveCrs, toWgs84, fromWgs84, guessCrs,
} from "../../server/logic/crs.js";

const definition_of = (code) => CRS_PRESETS.find((preset) => preset.code === code).definition;
const DEGREE_TOLERANCE = 1e-6;

describe("normalizeCrsCode", () => {
    const cases = [
        ["31370", "EPSG:31370"],
        [31370, "EPSG:31370"],
        ["epsg:31370", "EPSG:31370"],
        ["EPSG::31370", "EPSG:31370"],
        ["  EPSG:3812 ", "EPSG:3812"],
        ["urn:ogc:def:crs:EPSG::31370", "EPSG:31370"],
        ["urn:ogc:def:crs:EPSG:9.9.1:4326", "EPSG:4326"],
        ["http://www.opengis.net/def/crs/EPSG/0/32631", "EPSG:32631"],
        ["CRS84", "EPSG:4326"],
        ["urn:ogc:def:crs:OGC:1.3:CRS84", "EPSG:4326"],
        ["EPSG:04326", "EPSG:4326"],
    ];
    for (const [input, expected] of cases) {
        it(`maps ${JSON.stringify(input)} to ${expected}`, () => {
            assert.equal(normalizeCrsCode(input), expected);
        });
    }
    for (const input of [null, undefined, "", "abc", "EPSG:", "123", "1234567", "EPSG:31370x", "+proj=longlat"]) {
        it(`returns null for ${JSON.stringify(input)}`, () => {
            assert.equal(normalizeCrsCode(input), null);
        });
    }
});

describe("resolveCrs", () => {
    it("resolves every preset by code", () => {
        for (const preset of CRS_PRESETS) {
            assert.deepEqual(resolveCrs(preset.code), { code: preset.code, definition: preset.definition });
        }
    });

    it("resolves a bare number", () => {
        assert.equal(resolveCrs("31370").code, "EPSG:31370");
    });

    it("uses extra_definitions for a non-preset code", () => {
        const extra = { "EPSG:2154": "+proj=lcc +lat_1=49 +lat_2=44 +lat_0=46.5 +lon_0=3 +x_0=700000 +y_0=6600000 +ellps=GRS80 +units=m +no_defs" };
        assert.deepEqual(resolveCrs("EPSG:2154", extra), { code: "EPSG:2154", definition: extra["EPSG:2154"] });
    });

    it("prefers the preset over an extra definition of the same code", () => {
        const result = resolveCrs("EPSG:31370", { "EPSG:31370": "+proj=longlat +datum=WGS84 +no_defs" });
        assert.equal(result.definition, definition_of("EPSG:31370"));
    });

    it("accepts a raw proj4 string as CUSTOM", () => {
        const raw = "+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs";
        assert.deepEqual(resolveCrs(raw), { code: "CUSTOM", definition: raw });
    });

    it("accepts a WKT definition as CUSTOM", () => {
        const wkt = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
        assert.deepEqual(resolveCrs(wkt), { code: "CUSTOM", definition: wkt });
    });

    it("refuses an unknown EPSG code with a hint", () => {
        assert.throws(() => resolveCrs("EPSG:2154"), (error) => error instanceof CrsError && /not built in/.test(error.message));
    });

    it("refuses empty, null and non-code text", () => {
        for (const bad of ["", "   ", null, undefined, "Lambert", "hello world"]) {
            assert.throws(() => resolveCrs(bad), CrsError);
        }
    });

    it("refuses a raw definition proj4 cannot parse", () => {
        assert.throws(() => resolveCrs("+proj=doesnotexist +foo"), CrsError);
    });

    it("refuses an unusable extra definition", () => {
        assert.throws(() => resolveCrs("EPSG:9999", { "EPSG:9999": "+proj=nonsense" }), CrsError);
    });
});

describe("toWgs84 / fromWgs84", () => {
    it("Lambert 72 reference point matches the reference lon 4.3546 / lat 50.8404 (reference is rounded to 4 decimals)", () => {
        const { longitude, latitude } = toWgs84(149000, 170000, definition_of("EPSG:31370"));
        assert.ok(Math.abs(longitude - 4.3546) < 5e-5, `lon ${longitude}`);
        assert.ok(Math.abs(latitude - 50.8404) < 5e-5, `lat ${latitude}`);
    });

    const round_trip_cases = [
        ["EPSG:31370", 149000, 170000],
        ["EPSG:31370", 200000, 200000],
        ["EPSG:3812", 649328, 665262],
        ["EPSG:3812", 600000, 700000],
        ["EPSG:32631", 500000, 5640000],
        ["EPSG:3857", 485000, 6600000],
    ];
    for (const [code, x, y] of round_trip_cases) {
        it(`round-trips ${code} (${x}, ${y}) within 1 mm`, () => {
            const definition = definition_of(code);
            const { longitude, latitude } = toWgs84(x, y, definition);
            const back = fromWgs84(longitude, latitude, definition);
            assert.ok(Math.abs(back.x - x) < 0.001, `x ${back.x}`);
            assert.ok(Math.abs(back.y - y) < 0.001, `y ${back.y}`);
        });
    }

    it("UTM 31N central meridian maps to longitude 3", () => {
        const { longitude } = toWgs84(500000, 5600000, definition_of("EPSG:32631"));
        assert.ok(Math.abs(longitude - 3) < DEGREE_TOLERANCE);
    });

    it("Lambert 2008 false origin maps near Brussels region", () => {
        const { longitude, latitude } = toWgs84(649328, 665262, definition_of("EPSG:3812"));
        assert.ok(Math.abs(longitude - 4.35921583333333) < DEGREE_TOLERANCE);
        assert.ok(Math.abs(latitude - 50.797815) < DEGREE_TOLERANCE);
    });

    it("WGS84 as source is the identity", () => {
        const { longitude, latitude } = toWgs84(4.35, 50.84, definition_of("EPSG:4326"));
        assert.ok(Math.abs(longitude - 4.35) < 1e-12);
        assert.ok(Math.abs(latitude - 50.84) < 1e-12);
    });

    it("toWgs84 refuses non-finite inputs", () => {
        const definition = definition_of("EPSG:31370");
        for (const [x, y] of [[NaN, 1], [1, NaN], [Infinity, 1], [1, -Infinity], [undefined, 1], ["1", 1]]) {
            assert.throws(() => toWgs84(x, y, definition), CrsError);
        }
    });

    it("toWgs84 refuses a point that does not land on the globe", () => {
        // WGS84 source with latitude out of range.
        assert.throws(() => toWgs84(4, 95, definition_of("EPSG:4326")), CrsError);
        assert.throws(() => toWgs84(200, 10, definition_of("EPSG:4326")), CrsError);
    });

    it("fromWgs84 refuses non-finite and out-of-range inputs", () => {
        const definition = definition_of("EPSG:31370");
        for (const [lon, lat] of [[NaN, 50], [4, NaN], [Infinity, 50], [181, 50], [-181, 50], [4, 91], [4, -91]]) {
            assert.throws(() => fromWgs84(lon, lat, definition), CrsError);
        }
    });

    it("fromWgs84 accepts the exact range limits", () => {
        const result = fromWgs84(180, 0, definition_of("EPSG:4326"));
        assert.ok(Math.abs(result.x - 180) < 1e-9);
    });
});

describe("guessCrs", () => {
    it("returns nothing for an empty or non-finite sample", () => {
        const empty = { candidates: [], suggestion: null, axesProbablySwapped: false };
        assert.deepEqual(guessCrs([]), empty);
        assert.deepEqual(guessCrs([{ x: NaN, y: 1 }, { x: 1, y: Infinity }]), empty);
    });

    it("suggests WGS84 first for degrees", () => {
        const guess = guessCrs([{ x: 4.35, y: 50.84 }]);
        assert.equal(guess.suggestion, "EPSG:4326");
        assert.ok(guess.candidates.includes("EPSG:3857"));
        assert.equal(guess.axesProbablySwapped, false);
    });

    it("suggests Lambert 72 for typical Belgian values, narrowest first", () => {
        const guess = guessCrs([{ x: 149000, y: 170000 }, { x: 200000, y: 210000 }]);
        assert.equal(guess.suggestion, "EPSG:31370");
        assert.deepEqual(guess.candidates, ["EPSG:31370", "EPSG:3857"]);
    });

    it("suggests Lambert 2008 for values in 500k..800k", () => {
        const guess = guessCrs([{ x: 649328, y: 665262 }]);
        assert.equal(guess.suggestion, "EPSG:3812");
        assert.ok(guess.candidates.includes("EPSG:32631"));
        assert.ok(guess.candidates.indexOf("EPSG:3812") < guess.candidates.indexOf("EPSG:32631"));
    });

    it("suggests UTM 31N for northings in the millions", () => {
        const guess = guessCrs([{ x: 500000, y: 5640000 }]);
        assert.equal(guess.suggestion, "EPSG:32631");
        assert.equal(guess.candidates.includes("EPSG:31370"), false);
    });

    it("requires every point to fit", () => {
        const guess = guessCrs([{ x: 149000, y: 170000 }, { x: 600000, y: 600000 }]);
        assert.equal(guess.candidates.includes("EPSG:31370"), false);
        assert.deepEqual(guess.candidates, ["EPSG:3857"]);
    });

    it("ignores non-finite points when others are valid", () => {
        const guess = guessCrs([{ x: 149000, y: 170000 }, { x: NaN, y: 1 }]);
        assert.equal(guess.suggestion, "EPSG:31370");
    });

    it("returns a null suggestion when nothing fits", () => {
        const guess = guessCrs([{ x: 1e9, y: 1e9 }]);
        assert.deepEqual(guess, { candidates: [], suggestion: null, axesProbablySwapped: false });
    });

    it("flags latitude in X and longitude in Y", () => {
        const guess = guessCrs([{ x: 50.84, y: 4.35 }]);
        assert.equal(guess.axesProbablySwapped, true);
    });

    it("does not flag correctly ordered Belgian degrees nor unrelated values", () => {
        assert.equal(guessCrs([{ x: 4.35, y: 50.84 }]).axesProbablySwapped, false);
        assert.equal(guessCrs([{ x: 149000, y: 170000 }]).axesProbablySwapped, false);
    });
});
