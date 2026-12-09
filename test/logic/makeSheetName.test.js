import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { makeSheetName } from "../../server/logic/exportSanitize.js";

describe("makeSheetName", () => {
    it("keeps a plain name unchanged and registers it lower-cased", () => {
        const used = new Set();
        assert.equal(makeSheetName("Points A", used), "Points A");
        assert.deepEqual([...used], ["points a"]);
    });

    it("replaces every forbidden character with an underscore", () => {
        assert.equal(makeSheetName("a:b\\c/d?e*f[g]h", new Set()), "a_b_c_d_e_f_g_h");
        assert.equal(makeSheetName("tab\there\nnl", new Set()), "tab_here_nl");
    });

    it("strips leading and trailing apostrophes but keeps inner ones", () => {
        assert.equal(makeSheetName("'quoted'", new Set()), "quoted");
        assert.equal(makeSheetName("''a'b''", new Set()), "a'b");
    });

    it("falls back to Layer for empty, blank or apostrophe-only names", () => {
        for (const name of ["", "   ", "'", "''"]) {
            assert.equal(makeSheetName(name, new Set()), "Layer", JSON.stringify(name));
        }
    });

    it("never produces the reserved name History, in any case", () => {
        assert.equal(makeSheetName("History", new Set()), "History_");
        assert.equal(makeSheetName("hISTORY", new Set()), "hISTORY_");
    });

    it("truncates to 31 characters", () => {
        assert.equal(makeSheetName("x".repeat(40), new Set()), "x".repeat(31));
        assert.equal(makeSheetName("y".repeat(31), new Set()), "y".repeat(31));
    });

    it("makes names unique case-insensitively with a numbered suffix", () => {
        const used = new Set();
        assert.equal(makeSheetName("Roads", used), "Roads");
        assert.equal(makeSheetName("roads", used), "roads (2)");
        assert.equal(makeSheetName("ROADS", used), "ROADS (3)");
    });

    it("keeps the suffixed name within 31 characters", () => {
        const used = new Set();
        const long = "z".repeat(40);
        assert.equal(makeSheetName(long, used), "z".repeat(31));
        const second = makeSheetName(long, used);
        assert.equal(second, `${"z".repeat(27)} (2)`);
        assert.equal(second.length, 31);
        assert.equal(makeSheetName(long, used), `${"z".repeat(27)} (3)`);
    });

    it("makes a truncated name unique against an already used truncated name", () => {
        const used = new Set(["a".repeat(31)]);
        assert.equal(makeSheetName("a".repeat(35), used), `${"a".repeat(27)} (2)`);
    });

    it("never returns a name starting or ending with an apostrophe after truncation", () => {
        const name = makeSheetName(`${"a".repeat(30)}'tail`, new Set());
        assert.ok(!name.startsWith("'") && !name.endsWith("'"), JSON.stringify(name));
    });

    it("strips apostrophes that follow leading whitespace (BUG: kept today)", () => {
        assert.equal(makeSheetName(" 'history' ", new Set()), "history_");
        assert.equal(makeSheetName("  'x'  ", new Set()), "x");
    });

    it("never returns a name ending in History after truncation or a space-padded name", () => {
        const name = makeSheetName("History   ", new Set());
        assert.notEqual(name.toLowerCase(), "history");
    });
});
