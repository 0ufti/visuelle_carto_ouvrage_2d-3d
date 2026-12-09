import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    MAX_CATEGORY_DEPTH, collectDescendantIds, validateCategoryMove, validateNewCategoryParent, buildCategoryTree,
} from "../../server/logic/tree.js";

const cat = (id, parent_id = null, name = id, sort_order = 0) => ({ id, parent_id, name, sort_order });

/** Chain of the given length: c1 > c2 > ... > cN (c1 is top level). */
const chain = (length) => Array.from({ length }, (_, index) => cat(`c${index + 1}`, index === 0 ? null : `c${index}`));

// a
// ├─ b
// │   └─ d
// └─ c
// e
const SAMPLE = [cat("a"), cat("b", "a"), cat("c", "a"), cat("d", "b"), cat("e")];

describe("collectDescendantIds", () => {
    it("returns the root first, then descendants breadth-first", () => {
        assert.deepEqual(collectDescendantIds(SAMPLE, "a"), ["a", "b", "c", "d"]);
    });

    it("returns only the root for a leaf", () => {
        assert.deepEqual(collectDescendantIds(SAMPLE, "d"), ["d"]);
    });

    it("returns an empty list for an unknown id or empty input", () => {
        assert.deepEqual(collectDescendantIds(SAMPLE, "zzz"), []);
        assert.deepEqual(collectDescendantIds([], "a"), []);
    });

    it("terminates on an existing cycle", () => {
        const cyclic = [cat("a", "c"), cat("b", "a"), cat("c", "b")];
        assert.deepEqual(collectDescendantIds(cyclic, "a").sort(), ["a", "b", "c"]);
    });
});

describe("validateCategoryMove", () => {
    it("allows a plain move", () => {
        assert.deepEqual(validateCategoryMove(SAMPLE, "d", "c"), { allowed: true });
    });

    it("allows moving to the root, including from the root", () => {
        assert.deepEqual(validateCategoryMove(SAMPLE, "d", null), { allowed: true });
        assert.deepEqual(validateCategoryMove(SAMPLE, "e", null), { allowed: true });
    });

    it("refuses moving a category under itself", () => {
        const verdict = validateCategoryMove(SAMPLE, "a", "a");
        assert.equal(verdict.allowed, false);
        assert.match(verdict.reason, /inside itself/);
    });

    it("refuses moving under a descendant (child and grandchild)", () => {
        assert.equal(validateCategoryMove(SAMPLE, "a", "b").allowed, false);
        assert.equal(validateCategoryMove(SAMPLE, "a", "d").allowed, false);
    });

    it("refuses unknown moving id and unknown parent", () => {
        assert.match(validateCategoryMove(SAMPLE, "zzz", null).reason, /to move does not exist/);
        assert.match(validateCategoryMove(SAMPLE, "a", "zzz").reason, /target category does not exist/);
    });

    it("allows a move to the exact depth limit and refuses one level beyond (leaf)", () => {
        const categories = [...chain(4), cat("leaf")];
        // Parent c4 has depth 4: leaf would be at depth 5.
        assert.deepEqual(validateCategoryMove(categories, "leaf", "c4", 5), { allowed: true });
        assert.equal(validateCategoryMove(categories, "leaf", "c4", 4).allowed, false);
    });

    it("counts the height of the moved subtree", () => {
        // Subtree s1 > s2 > s3 (height 3) moved under c2 (depth 2): deepest at 2+3 = 5.
        const categories = [...chain(2), cat("s1"), cat("s2", "s1"), cat("s3", "s2")];
        assert.deepEqual(validateCategoryMove(categories, "s1", "c2", 5), { allowed: true });
        const verdict = validateCategoryMove(categories, "s1", "c2", 4);
        assert.equal(verdict.allowed, false);
        assert.match(verdict.reason, /deeper than 4 levels/);
    });

    it("uses the deepest branch, not the first one", () => {
        const categories = [cat("p"), cat("r"), cat("s1", "r"), cat("short", "r"), cat("s2", "s1"), cat("s3", "s2")];
        // Subtree r height 4 (r, s1, s2, s3) under p (depth 1) -> 5.
        assert.equal(validateCategoryMove(categories, "r", "p", 5).allowed, true);
        assert.equal(validateCategoryMove(categories, "r", "p", 4).allowed, false);
    });

    it("moving to root of a deep subtree fits when height equals the limit", () => {
        const categories = chain(4);
        assert.equal(validateCategoryMove(categories, "c1", null, 4).allowed, true);
        assert.equal(validateCategoryMove(categories, "c1", null, 3).allowed, false);
    });

    it("moving a deep subtree up reduces depth", () => {
        const categories = [...chain(5), cat("x")];
        assert.equal(validateCategoryMove(categories, "c5", "x", 2).allowed, true);
    });

    it("uses the default limit of 32", () => {
        assert.equal(MAX_CATEGORY_DEPTH, 32);
        const categories = [...chain(32), cat("leaf")];
        assert.equal(validateCategoryMove(categories, "leaf", "c31").allowed, true);
        assert.equal(validateCategoryMove(categories, "leaf", "c32").allowed, false);
    });

    it("refuses when existing data has a cycle or a missing ancestor", () => {
        const cyclic = [cat("a", "b"), cat("b", "a"), cat("x")];
        assert.equal(validateCategoryMove(cyclic, "x", "a").allowed, false);
        const dangling = [cat("a", "missing"), cat("x")];
        assert.equal(validateCategoryMove(dangling, "x", "a").allowed, false);
    });
});

describe("validateNewCategoryParent", () => {
    it("allows top level without looking at the list", () => {
        assert.deepEqual(validateNewCategoryParent([], null), { allowed: true });
    });

    it("allows an existing parent below the limit", () => {
        assert.deepEqual(validateNewCategoryParent(SAMPLE, "d"), { allowed: true });
    });

    it("refuses an unknown parent", () => {
        assert.match(validateNewCategoryParent(SAMPLE, "zzz").reason, /does not exist/);
    });

    it("enforces the depth limit exactly", () => {
        const categories = chain(3);
        assert.equal(validateNewCategoryParent(categories, "c3", 4).allowed, true);
        assert.equal(validateNewCategoryParent(categories, "c3", 3).allowed, false);
    });

    it("refuses a parent in a broken ancestry", () => {
        assert.equal(validateNewCategoryParent([cat("a", "b"), cat("b", "a")], "a").allowed, false);
    });
});

describe("buildCategoryTree", () => {
    it("nests children and sorts by sort_order then name", () => {
        const categories = [
            cat("r2", null, "Beta", 1),
            cat("r1", null, "Zulu", 0),
            cat("r0", null, "Alpha", 0),
            cat("k2", "r1", "b", 5),
            cat("k1", "r1", "a", 5),
            cat("k0", "r1", "z", 1),
        ];
        const { roots, orphans } = buildCategoryTree(categories);
        assert.deepEqual(orphans, []);
        assert.deepEqual(roots.map((node) => node.id), ["r0", "r1", "r2"]);
        assert.deepEqual(roots[1].children.map((node) => node.id), ["k0", "k1", "k2"]);
        assert.deepEqual(roots[0].children, []);
    });

    it("treats a missing sort_order as 0", () => {
        const { roots } = buildCategoryTree([{ id: "b", parent_id: null, name: "b" }, { id: "a", parent_id: null, name: "a", sort_order: 0 }]);
        assert.deepEqual(roots.map((node) => node.id), ["a", "b"]);
    });

    it("does not mutate the input objects", () => {
        const input = [cat("a"), cat("b", "a")];
        buildCategoryTree(input);
        assert.equal("children" in input[0], false);
    });

    it("returns empty roots and orphans for no categories", () => {
        assert.deepEqual(buildCategoryTree([]), { roots: [], orphans: [] });
    });

    it("reports categories with a missing parent as orphans, with their subtree", () => {
        const { roots, orphans } = buildCategoryTree([cat("a"), cat("o", "gone"), cat("o2", "o")]);
        assert.deepEqual(roots.map((node) => node.id), ["a"]);
        assert.deepEqual(orphans.map((node) => node.id).sort(), ["o", "o2"]);
    });

    it("reports a pre-existing cycle as orphans without looping", () => {
        const { roots, orphans } = buildCategoryTree([cat("a"), cat("x", "y"), cat("y", "x")]);
        assert.deepEqual(roots.map((node) => node.id), ["a"]);
        assert.deepEqual(orphans.map((node) => node.id).sort(), ["x", "y"]);
    });

    it("accounts for every category exactly once", () => {
        const { roots, orphans } = buildCategoryTree(SAMPLE);
        const seen = [];
        const walk = (nodes) => nodes.forEach((node) => { seen.push(node.id); walk(node.children); });
        walk(roots);
        assert.deepEqual([...seen, ...orphans.map((node) => node.id)].sort(), ["a", "b", "c", "d", "e"]);
    });
});
