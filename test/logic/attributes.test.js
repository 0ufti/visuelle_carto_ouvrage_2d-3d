import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    checkValueForType, validateAttributeChanges, validateNewColumn, MAX_TEXT_LENGTH, MAX_COLUMN_NAME_LENGTH,
} from "../../server/logic/attributes.js";

describe("checkValueForType", () => {
    it("accepts null for every type, even an unknown one", () => {
        for (const type of ["text", "number", "boolean", "date", "weird"]) {
            assert.equal(checkValueForType(type, null), null);
        }
    });

    const cases = [
        ["number", 0, null],
        ["number", -1.5, null],
        ["number", 1e300, null],
        ["number", NaN, "expects a number"],
        ["number", Infinity, "expects a number"],
        ["number", -Infinity, "expects a number"],
        ["number", "12", "expects a number"],
        ["number", true, "expects a number"],
        ["number", undefined, "expects a number"],
        ["boolean", true, null],
        ["boolean", false, null],
        ["boolean", 1, "expects true or false"],
        ["boolean", "true", "expects true or false"],
        ["date", "2024-02-29", null],
        ["date", "2024-02-29T10:30", null],
        ["date", "2024-02-29T10:30:15", null],
        ["date", "2024-02-29T10:30:15.123Z", null],
        ["date", "2024-02-29T10:30:15+01:00", null],
        ["date", "2024-02-29T10:30:15-0100", null],
        ["date", "29/02/2024", "expects a date (YYYY-MM-DD)"],
        ["date", "2024-2-9", "expects a date (YYYY-MM-DD)"],
        ["date", "2024-02-29 10:30", "expects a date (YYYY-MM-DD)"],
        ["date", " 2024-02-29", "expects a date (YYYY-MM-DD)"],
        ["date", 20240229, "expects a date (YYYY-MM-DD)"],
        ["date", "", "expects a date (YYYY-MM-DD)"],
        ["text", "", null],
        ["text", "hello", null],
        ["text", 3.14, null],
        ["text", true, null],
        ["text", {}, "expects text"],
        ["text", [], "expects text"],
        ["text", undefined, "expects text"],
    ];
    for (const [type, value, expected] of cases) {
        it(`${type} ${String(value)} (${typeof value}) -> ${expected}`, () => {
            assert.equal(checkValueForType(type, value), expected);
        });
    }

    it("text refuses NaN and Infinity", () => {
        assert.equal(checkValueForType("text", NaN), "expects text");
        assert.equal(checkValueForType("text", Infinity), "expects text");
    });

    it("limits text to MAX_TEXT_LENGTH characters", () => {
        assert.equal(checkValueForType("text", "a".repeat(MAX_TEXT_LENGTH)), null);
        assert.equal(checkValueForType("text", "a".repeat(MAX_TEXT_LENGTH + 1)), `is limited to ${MAX_TEXT_LENGTH} characters`);
    });

    it("reports an unknown type", () => {
        assert.equal(checkValueForType("geometry", 1), "has an unknown type \"geometry\"");
    });
});

describe("validateAttributeChanges", () => {
    const columns = [
        { name: "X", type: "number", role: "x" },
        { name: "Y", type: "number", role: "y" },
        { name: "label", type: "text", role: null },
        { name: "count", type: "number", role: null },
    ];

    it("accepts valid changes, empty changes and null", () => {
        assert.deepEqual(validateAttributeChanges(columns, { label: "a", count: 3 }), []);
        assert.deepEqual(validateAttributeChanges(columns, {}), []);
        assert.deepEqual(validateAttributeChanges(columns, { count: null }), []);
    });

    it("refuses an unknown column", () => {
        assert.deepEqual(validateAttributeChanges(columns, { nope: 1 }), [
            "Column \"nope\" does not exist in this layer: add the column first.",
        ]);
    });

    it("is case-sensitive on column names", () => {
        assert.equal(validateAttributeChanges(columns, { LABEL: "a" }).length, 1);
    });

    it("refuses a coordinate-role column with a dedicated message", () => {
        assert.deepEqual(validateAttributeChanges(columns, { X: 5 }), [
            "\"X\" is a coordinate column: change the position instead.",
        ]);
    });

    it("refuses a type mismatch with the column name and problem", () => {
        assert.deepEqual(validateAttributeChanges(columns, { count: "many" }), ["Column \"count\" expects a number."]);
    });

    it("collects one problem per bad change", () => {
        const problems = validateAttributeChanges(columns, { X: 1, nope: 1, count: NaN, label: "ok" });
        assert.equal(problems.length, 3);
    });

    it("does not treat inherited object keys as columns", () => {
        assert.equal(validateAttributeChanges(columns, { constructor: 1 }).length, 1);
    });
});

describe("validateNewColumn", () => {
    const columns = [{ name: "Label" }, { name: "Épaisseur" }];

    it("accepts a fresh name with a valid type", () => {
        assert.deepEqual(validateNewColumn(columns, "depth", "number"), []);
    });

    it("refuses empty, blank and non-string names", () => {
        for (const name of ["", "   ", null, undefined, 5]) {
            assert.deepEqual(validateNewColumn(columns, name, "text"), ["The column needs a name."]);
        }
    });

    it("limits the trimmed name to MAX_COLUMN_NAME_LENGTH", () => {
        assert.deepEqual(validateNewColumn(columns, "a".repeat(MAX_COLUMN_NAME_LENGTH), "text"), []);
        assert.deepEqual(validateNewColumn(columns, ` ${"a".repeat(MAX_COLUMN_NAME_LENGTH)} `, "text"), []);
        assert.deepEqual(validateNewColumn(columns, "a".repeat(MAX_COLUMN_NAME_LENGTH + 1), "text"), [
            `Column names are limited to ${MAX_COLUMN_NAME_LENGTH} characters.`,
        ]);
    });

    it("refuses control characters", () => {
        for (const name of ["a\nb", "a\u0000b", "a\tb"]) {
            assert.deepEqual(validateNewColumn(columns, name, "text"), ["Column names cannot contain control characters."]);
        }
    });

    it("refuses a case-insensitive duplicate, using the trimmed name in the message", () => {
        assert.deepEqual(validateNewColumn(columns, "  lABEL ", "text"), [
            "A column named \"lABEL\" already exists (names are not case-sensitive).",
        ]);
        assert.equal(validateNewColumn(columns, "épaisseur", "text").length, 1);
    });

    it("refuses a bad type and reports it together with a bad name", () => {
        assert.deepEqual(validateNewColumn(columns, "ok", "geometry"), ["Column type must be one of: text, number, boolean, date."]);
        assert.equal(validateNewColumn(columns, "", "geometry").length, 2);
        assert.equal(validateNewColumn(columns, "ok", undefined).length, 1);
    });
});
