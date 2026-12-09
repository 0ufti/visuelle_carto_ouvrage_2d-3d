import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { resolvePointPosition } from "../../server/logic/pointPosition.js";
import { resolveCrs, toWgs84 } from "../../server/logic/crs.js";

const { definition: LAMBERT72 } = resolveCrs("EPSG:31370");
// Brussels centre, Lambert 72.
const SOURCE_X = 149000;
const SOURCE_Y = 170000;
const brussels = toWgs84(SOURCE_X, SOURCE_Y, LAMBERT72);
const current = {
    longitude: brussels.longitude, latitude: brussels.latitude, height: 12,
    sourceX: SOURCE_X, sourceY: SOURCE_Y, sourceZ: 12,
};

function assert_near(actual, expected, tolerance, label) {
    assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);
}

describe("resolvePointPosition", () => {
    it("sanity: the Lambert 72 fixture lies in Brussels", () => {
        assert_near(brussels.longitude, 4.35, 0.1, "lon");
        assert_near(brussels.latitude, 50.85, 0.1, "lat");
    });

    it("keeps the current position when nothing changes", () => {
        assert.deepEqual(resolvePointPosition(current, {}, LAMBERT72), current);
    });

    it("keeps the position and takes only a new height", () => {
        const result = resolvePointPosition(current, { height: 30 }, LAMBERT72);
        assert.deepEqual(result, { ...current, height: 30, sourceZ: 30 });
    });

    it("sets sourceX/sourceY and recomputes lon/lat, keeping the source values exactly", () => {
        const result = resolvePointPosition(current, { sourceX: 150000, sourceY: 171000 }, LAMBERT72);
        const expected = toWgs84(150000, 171000, LAMBERT72);
        assert.equal(result.sourceX, 150000);
        assert.equal(result.sourceY, 171000);
        assert.equal(result.longitude, expected.longitude);
        assert.equal(result.latitude, expected.latitude);
        assert.equal(result.height, 12);
        assert.equal(result.sourceZ, 12);
    });

    it("a partial source change keeps the other axis", () => {
        const only_x = resolvePointPosition(current, { sourceX: 150000 }, LAMBERT72);
        assert.equal(only_x.sourceX, 150000);
        assert.equal(only_x.sourceY, SOURCE_Y);
        assert.equal(only_x.latitude, toWgs84(150000, SOURCE_Y, LAMBERT72).latitude);
        const only_y = resolvePointPosition(current, { sourceY: 171000 }, LAMBERT72);
        assert.equal(only_y.sourceX, SOURCE_X);
        assert.equal(only_y.sourceY, 171000);
    });

    it("a lon/lat change round-trips to the source CRS", () => {
        const result = resolvePointPosition(current, { longitude: 4.36, latitude: 50.86 }, LAMBERT72);
        assert.equal(result.longitude, 4.36);
        assert.equal(result.latitude, 50.86);
        const back = toWgs84(result.sourceX, result.sourceY, LAMBERT72);
        assert_near(back.longitude, 4.36, 1e-8, "lon");
        assert_near(back.latitude, 50.86, 1e-8, "lat");
    });

    it("a partial lon/lat change keeps the other coordinate", () => {
        const result = resolvePointPosition(current, { longitude: 4.4 }, LAMBERT72);
        assert.equal(result.longitude, 4.4);
        assert.equal(result.latitude, current.latitude);
    });

    it("accepts z through sourceZ or height, both when equal, and null to clear", () => {
        assert.equal(resolvePointPosition(current, { sourceZ: 5 }, LAMBERT72).height, 5);
        assert.equal(resolvePointPosition(current, { height: 5 }, LAMBERT72).sourceZ, 5);
        assert.equal(resolvePointPosition(current, { sourceZ: 5, height: 5 }, LAMBERT72).sourceZ, 5);
        const cleared = resolvePointPosition(current, { sourceZ: null }, LAMBERT72);
        assert.equal(cleared.sourceZ, null);
        assert.equal(cleared.height, null);
    });

    it("applies z together with a source change and with a lon/lat change", () => {
        assert.equal(resolvePointPosition(current, { sourceX: 150000, height: 7 }, LAMBERT72).sourceZ, 7);
        assert.equal(resolvePointPosition(current, { longitude: 4.4, latitude: 50.8, sourceZ: 7 }, LAMBERT72).height, 7);
    });

    it("falls back to height when the stored sourceZ is null, and to null without z", () => {
        const height_only = { ...current, sourceZ: null, height: 9 };
        assert.equal(resolvePointPosition(height_only, { sourceX: 150000 }, LAMBERT72).sourceZ, 9);
        const no_z = { ...current, sourceZ: null, height: null };
        assert.equal(resolvePointPosition(no_z, {}, LAMBERT72).sourceZ, null);
    });

    it("refuses source and lon/lat changes given together", () => {
        assert.throws(() => resolvePointPosition(current, { sourceX: 1, longitude: 4 }, LAMBERT72), /either sourceX\/sourceY or longitude\/latitude/);
        assert.throws(() => resolvePointPosition(current, { sourceY: 1, latitude: 50 }, LAMBERT72), /not both/);
    });

    it("refuses sourceZ different from height", () => {
        assert.throws(() => resolvePointPosition(current, { sourceZ: 1, height: 2 }, LAMBERT72), /must be equal/);
    });

    it("a new point needs a complete position", () => {
        assert.throws(() => resolvePointPosition(null, {}, LAMBERT72), /needs a position/);
        assert.throws(() => resolvePointPosition(null, { height: 3 }, LAMBERT72), /needs a position/);
        assert.throws(() => resolvePointPosition(null, { sourceX: 1 }, LAMBERT72), /needs both X and Y/);
        assert.throws(() => resolvePointPosition(null, { longitude: 4 }, LAMBERT72), /needs both longitude and latitude/);
    });

    it("creates a new point from source coordinates or lon/lat, z defaulting to null", () => {
        const from_source = resolvePointPosition(null, { sourceX: SOURCE_X, sourceY: SOURCE_Y }, LAMBERT72);
        assert.equal(from_source.height, null);
        assert.equal(from_source.sourceZ, null);
        assert_near(from_source.longitude, brussels.longitude, 1e-12, "lon");
        const from_wgs = resolvePointPosition(null, { longitude: 4.35, latitude: 50.85, height: 2 }, LAMBERT72);
        assert.equal(from_wgs.sourceZ, 2);
        assert_near(from_wgs.sourceX, 148900, 2000, "x");
    });
});
