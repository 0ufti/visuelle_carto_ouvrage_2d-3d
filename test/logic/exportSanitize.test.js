import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    sanitizeSpreadsheetValue, restoreSpreadsheetValue, quoteSqlIdentifier, buildGpkgColumnNames, makeGpkgTableName,
} from "../../server/logic/exportSanitize.js";

describe("spreadsheet value sanitising", () => {
    for (const trigger of ["=", "+", "-", "@", "\t", "\r"]) {
        it(`prefixes text starting with ${JSON.stringify(trigger)}`, () => {
            assert.equal(sanitizeSpreadsheetValue(`${trigger}1+1`), `'${trigger}1+1`);
        });
    }

    it("leaves ordinary text, empty text, numbers, booleans, null and undefined unchanged", () => {
        for (const value of ["hello", "", " =x", "a=b", 5, -5, 0, true, null, undefined]) {
            assert.equal(sanitizeSpreadsheetValue(value), value);
        }
    });

    it("neutralises a classic payload", () => {
        assert.equal(sanitizeSpreadsheetValue("=HYPERLINK(\"http://evil\",\"x\")"), "'=HYPERLINK(\"http://evil\",\"x\")");
    });

    it("round-trips via restore", () => {
        for (const value of ["=SUM(A1)", "+1", "-1 dash", "@user", "\tTab", "\rCR", "plain", "", "'quoted", "it's"]) {
            assert.equal(restoreSpreadsheetValue(sanitizeSpreadsheetValue(value)), value);
        }
    });

    it("keeps a user's own leading apostrophe on ordinary text", () => {
        assert.equal(restoreSpreadsheetValue("'hello"), "'hello");
        assert.equal(restoreSpreadsheetValue("'"), "'");
    });

    it("restore leaves non-strings alone", () => {
        for (const value of [1, null, undefined, true]) {
            assert.equal(restoreSpreadsheetValue(value), value);
        }
    });

    it("restores a value that was already quoted by the user, only once", () => {
        // A user text "'=x" is sanitised to "''=x" (starts with "'", not a trigger) -> unchanged.
        assert.equal(sanitizeSpreadsheetValue("'=x"), "'=x");
        // Known limit: such a value is restored as "=x" on re-import.
        assert.equal(restoreSpreadsheetValue("'=x"), "=x");
    });
});

describe("quoteSqlIdentifier", () => {
    it("wraps in double quotes", () => {
        assert.equal(quoteSqlIdentifier("points"), "\"points\"");
        assert.equal(quoteSqlIdentifier("Nom du point é"), "\"Nom du point é\"");
    });

    it("doubles inner quotes", () => {
        assert.equal(quoteSqlIdentifier("a\"b"), "\"a\"\"b\"");
        assert.equal(quoteSqlIdentifier("\"; DROP TABLE x; --"), "\"\"\"; DROP TABLE x; --\"");
        assert.equal(quoteSqlIdentifier("\"\""), "\"\"\"\"\"\"");
    });

    it("refuses empty, NUL-containing and non-string names", () => {
        for (const bad of ["", "a\u0000b", "\u0000", null, undefined, 5, {}]) {
            assert.throws(() => quoteSqlIdentifier(bad), /Invalid SQL identifier/);
        }
    });
});

describe("buildGpkgColumnNames", () => {
    const entries = (map) => [...map.entries()];

    it("keeps ordinary names as they are", () => {
        assert.deepEqual(entries(buildGpkgColumnNames(["Nom", "Date mesure", "Élévation"])), [
            ["Nom", "Nom"], ["Date mesure", "Date mesure"], ["Élévation", "Élévation"],
        ]);
    });

    it("renames names colliding with the reserved fid and geom, case-insensitively", () => {
        assert.deepEqual(entries(buildGpkgColumnNames(["fid", "GEOM", "Fid"])), [
            ["fid", "fid_2"], ["GEOM", "GEOM_2"], ["Fid", "Fid_3"],
        ]);
    });

    it("de-duplicates case-insensitively", () => {
        assert.deepEqual(entries(buildGpkgColumnNames(["a", "A", "b", "B"])), [["a", "a"], ["A", "A_2"], ["b", "b"], ["B", "B_2"]]);
    });

    it("avoids colliding with a name produced by an earlier suffix", () => {
        const result = buildGpkgColumnNames(["a", "A", "a_2"]);
        assert.deepEqual([...result.values()], ["a", "A_2", "a_2_2"]);
    });

    it("prefixes reserved SQLite/GPKG prefixes", () => {
        const result = buildGpkgColumnNames(["gpkg_x", "RTREE_y", "sqlite_z"]);
        assert.deepEqual([...result.values()], ["attr_gpkg_x", "attr_RTREE_y", "attr_sqlite_z"]);
    });

    it("strips control characters and falls back for blank names", () => {
        const result = buildGpkgColumnNames(["a\u0000b\n", "   ", "\u0001"]);
        assert.deepEqual([...result.values()], ["ab", "column", "column_2"]);
    });

    it("honours custom reserved names", () => {
        assert.equal(buildGpkgColumnNames(["id"], ["ID"]).get("id"), "id_2");
    });

    it("yields names that all quote cleanly", () => {
        for (const name of buildGpkgColumnNames(["a\"b", "", "x"]).values()) {
            assert.doesNotThrow(() => quoteSqlIdentifier(name));
        }
    });
});

describe("makeGpkgTableName", () => {
    it("keeps simple names", () => {
        assert.equal(makeGpkgTableName("Points", new Set()), "Points");
    });

    it("strips accents and replaces other characters with underscores", () => {
        assert.equal(makeGpkgTableName("Égouts & réseaux (2024)", new Set()), "Egouts_reseaux_2024");
    });

    it("prefixes names that do not start with a letter", () => {
        assert.equal(makeGpkgTableName("2024 mesures", new Set()), "layer_2024_mesures");
        assert.equal(makeGpkgTableName("_x", new Set()), "x");
    });

    it("falls back to 'layer' for names with nothing usable", () => {
        assert.equal(makeGpkgTableName("日本語", new Set()), "layer");
        assert.equal(makeGpkgTableName("", new Set()), "layer");
        assert.equal(makeGpkgTableName("!!!", new Set()), "layer");
    });

    it("prefixes reserved prefixes", () => {
        assert.equal(makeGpkgTableName("gpkg_contents", new Set()), "layer_gpkg_contents");
        assert.equal(makeGpkgTableName("sqlite_master", new Set()), "layer_sqlite_master");
        assert.equal(makeGpkgTableName("rtree_a", new Set()), "layer_rtree_a");
    });

    it("truncates to 60 characters", () => {
        assert.equal(makeGpkgTableName("a".repeat(100), new Set()).length, 60);
    });

    it("is unique case-insensitively and records names lower-cased", () => {
        const used = new Set();
        assert.equal(makeGpkgTableName("Points", used), "Points");
        assert.equal(makeGpkgTableName("points", used), "points_2");
        assert.equal(makeGpkgTableName("POINTS", used), "POINTS_3");
        assert.deepEqual([...used].sort(), ["points", "points_2", "points_3"]);
    });

    it("produces only safe characters for hostile input", () => {
        const name = makeGpkgTableName("x\"; DROP TABLE gpkg_contents; --", new Set());
        assert.match(name, /^[A-Za-z][A-Za-z0-9_]*$/);
    });
});
