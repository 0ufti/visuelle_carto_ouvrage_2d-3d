/**
 * Category tree logic over a flat adjacency list ({ id, parent_id }).
 *
 * Moves are validated here, before any write, because a cycle would make the
 * recursive queries used for "export with sub-categories" loop forever.
 */

/** Deepest nesting allowed (a top-level category has depth 1). */
export const MAX_CATEGORY_DEPTH = 32;

/**
 * Index categories by id and by parent.
 *
 * @param {Array<{id: string, parent_id: string|null}>} categories — all categories of one project
 * @returns {{by_id: Map<string, object>, children_by_parent: Map<string|null, object[]>}}
 */
function indexCategories(categories) {
    const by_id = new Map();
    const children_by_parent = new Map();
    for (const category of categories) {
        by_id.set(category.id, category);
        const parent_key = category.parent_id ?? null;
        if (!children_by_parent.has(parent_key)) {
            children_by_parent.set(parent_key, []);
        }
        children_by_parent.get(parent_key).push(category);
    }
    return { by_id, children_by_parent };
}

/**
 * Collect a category and all its descendants (breadth-first).
 *
 * @param {Array<{id: string, parent_id: string|null}>} categories — all categories of one project
 * @param {string} root_id — id of the starting category
 * @returns {string[]} root_id first, then every descendant id; empty when root_id is unknown
 */
export function collectDescendantIds(categories, root_id) {
    const { by_id, children_by_parent } = indexCategories(categories);
    if (!by_id.has(root_id)) {
        return [];
    }
    const visited = new Set([root_id]);
    const queue = [root_id];
    while (queue.length > 0) {
        const current_id = queue.shift();
        for (const child of children_by_parent.get(current_id) ?? []) {
            // The visited check keeps corrupted data (an existing cycle) from looping forever.
            if (!visited.has(child.id)) {
                visited.add(child.id);
                queue.push(child.id);
            }
        }
    }
    return [...visited];
}

/**
 * Depth of a category: 1 for top level, parent's depth + 1 otherwise.
 *
 * @param {Map<string, {id: string, parent_id: string|null}>} by_id — categories by id
 * @param {string} category_id — category to measure
 * @returns {number} depth, or Infinity when the ancestry has a cycle or a missing parent
 */
function depthOf(by_id, category_id) {
    let depth = 0;
    let current = by_id.get(category_id);
    const seen = new Set();
    while (current) {
        if (seen.has(current.id)) {
            return Infinity;
        }
        seen.add(current.id);
        depth += 1;
        if (current.parent_id === null || current.parent_id === undefined) {
            return depth;
        }
        current = by_id.get(current.parent_id);
    }
    return Infinity;
}

/**
 * Decide whether a category may be moved under a new parent.
 *
 * Refuses: unknown category or parent, a parent from another project (absent
 * from the list), the category itself or one of its descendants as parent,
 * and moves that would exceed max_depth for the deepest moved descendant.
 *
 * @param {Array<{id: string, parent_id: string|null}>} categories — all categories of the project
 * @param {string} moving_id — category being moved
 * @param {string|null} new_parent_id — target parent, null for top level
 * @param {number} [max_depth] — deepest allowed nesting
 * @returns {{allowed: true} | {allowed: false, reason: string}}
 */
export function validateCategoryMove(categories, moving_id, new_parent_id, max_depth = MAX_CATEGORY_DEPTH) {
    const { by_id } = indexCategories(categories);
    if (!by_id.has(moving_id)) {
        return { allowed: false, reason: "The category to move does not exist in this project." };
    }
    if (new_parent_id !== null && !by_id.has(new_parent_id)) {
        return { allowed: false, reason: "The target category does not exist in this project." };
    }
    const subtree_ids = collectDescendantIds(categories, moving_id);
    if (new_parent_id !== null && subtree_ids.includes(new_parent_id)) {
        return { allowed: false, reason: "A category cannot be moved inside itself or one of its sub-categories." };
    }

    const parent_depth = new_parent_id === null ? 0 : depthOf(by_id, new_parent_id);
    const moving_depth = depthOf(by_id, moving_id);
    let deepest_relative = 0;
    for (const descendant_id of subtree_ids) {
        deepest_relative = Math.max(deepest_relative, depthOf(by_id, descendant_id) - moving_depth);
    }
    const resulting_depth = parent_depth + 1 + deepest_relative;
    if (!Number.isFinite(resulting_depth) || resulting_depth > max_depth) {
        return { allowed: false, reason: `This move would nest categories deeper than ${max_depth} levels.` };
    }
    return { allowed: true };
}

/**
 * Validate the parent of a new category.
 *
 * @param {Array<{id: string, parent_id: string|null}>} categories — all categories of the project
 * @param {string|null} parent_id — chosen parent, null for top level
 * @param {number} [max_depth] — deepest allowed nesting
 * @returns {{allowed: true} | {allowed: false, reason: string}}
 */
export function validateNewCategoryParent(categories, parent_id, max_depth = MAX_CATEGORY_DEPTH) {
    if (parent_id === null) {
        return { allowed: true };
    }
    const { by_id } = indexCategories(categories);
    if (!by_id.has(parent_id)) {
        return { allowed: false, reason: "The parent category does not exist in this project." };
    }
    if (depthOf(by_id, parent_id) + 1 > max_depth) {
        return { allowed: false, reason: `Categories cannot be nested deeper than ${max_depth} levels.` };
    }
    return { allowed: true };
}

/**
 * Build the nested tree for display, children sorted by sort_order then name.
 *
 * Categories whose parent is missing (or that sit in a cycle) are not reachable
 * from the top level; they are returned in `orphans` instead of being dropped
 * silently, so the UI can offer to re-attach them.
 *
 * @template {{id: string, parent_id: string|null, name: string, sort_order?: number}} Category
 * @param {Category[]} categories — all categories of one project
 * @returns {{roots: Array<Category & {children: object[]}>, orphans: Category[]}}
 */
export function buildCategoryTree(categories) {
    const { children_by_parent } = indexCategories(categories);
    const compare = (first, second) =>
        (first.sort_order ?? 0) - (second.sort_order ?? 0) || first.name.localeCompare(second.name);
    const reached = new Set();

    const buildNode = (category) => {
        reached.add(category.id);
        const children = (children_by_parent.get(category.id) ?? [])
            .filter((child) => !reached.has(child.id))
            .sort(compare)
            .map(buildNode);
        return { ...category, children };
    };

    const roots = (children_by_parent.get(null) ?? []).slice().sort(compare).map(buildNode);
    const orphans = categories.filter((category) => !reached.has(category.id));
    return { roots, orphans };
}
