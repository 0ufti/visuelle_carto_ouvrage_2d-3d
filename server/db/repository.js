/**
 * Data-access layer: the only module that runs SQL on the application
 * database. Every query is scoped by company_id, given once when the
 * repository is created, so phase 2 (multi-company) only has to create one
 * repository per authenticated request.
 *
 * Rows are returned as camelCase objects with JSON columns parsed.
 * Functions return null (single item) or [] when nothing matches; routes
 * turn null into NotFoundError.
 */

import crypto from "node:crypto";

/**
 * Convert a projects row to its API shape.
 * @param {object} row — projects row
 * @returns {object} project
 */
function toProject(row) {
    return {
        id: row.id, name: row.name, description: row.description,
        createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

/**
 * @param {object} row — categories row
 * @returns {object} category; parent_id kept in snake_case too because tree.js consumes it
 */
function toCategory(row) {
    return {
        id: row.id, projectId: row.project_id, parentId: row.parent_id, parent_id: row.parent_id,
        name: row.name, sortOrder: row.sort_order, sort_order: row.sort_order,
        createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

/**
 * @param {object} row — layers row, optionally with point_count
 * @returns {object} layer
 */
function toLayer(row) {
    return {
        id: row.id, categoryId: row.category_id, name: row.name,
        sourceType: row.source_type, sourceFilename: row.source_filename, sourceCrs: row.source_crs,
        columns: JSON.parse(row.columns_json), style: JSON.parse(row.style_json),
        pointCount: row.point_count ?? undefined,
        createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

/**
 * @param {object} row — points row
 * @returns {object} point
 */
function toPoint(row) {
    return {
        id: row.id, layerId: row.layer_id,
        longitude: row.longitude, latitude: row.latitude, height: row.height,
        sourceX: row.source_x, sourceY: row.source_y, sourceZ: row.source_z,
        attributes: JSON.parse(row.attributes_json), sortOrder: row.sort_order,
        createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

/**
 * @param {object} row — models row
 * @returns {object} model (stored_filename is internal and not exposed)
 */
function toModel(row) {
    return {
        id: row.id, categoryId: row.category_id, name: row.name,
        originalFilename: row.original_filename, sizeBytes: row.size_bytes,
        longitude: row.longitude, latitude: row.latitude, heightMeters: row.height_meters,
        headingDegrees: row.heading_degrees, pitchDegrees: row.pitch_degrees, rollDegrees: row.roll_degrees,
        scale: row.scale, createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

/**
 * Create a repository bound to one company.
 *
 * @param {import("node:sqlite").DatabaseSync} database — open, migrated database
 * @param {string} company_id — company every read and write is scoped to
 * @param {() => string} [now] — clock returning an ISO timestamp (injected in tests)
 * @returns {object} repository functions (see below)
 */
export function createRepository(database, company_id, now = () => new Date().toISOString()) {
    /**
     * Run a function inside a transaction; rolls back on any error.
     * @template T
     * @param {() => T} work — function doing the writes
     * @returns {T} what work returned
     */
    function inTransaction(work) {
        database.exec("BEGIN IMMEDIATE");
        try {
            const result = work();
            database.exec("COMMIT");
            return result;
        } catch (error) {
            database.exec("ROLLBACK");
            throw error;
        }
    }

    // ---------- projects ----------

    function listProjects() {
        return database.prepare("SELECT * FROM projects WHERE company_id = ? ORDER BY name COLLATE NOCASE, id")
            .all(company_id).map(toProject);
    }

    function getProject(project_id) {
        const row = database.prepare("SELECT * FROM projects WHERE id = ? AND company_id = ?").get(project_id, company_id);
        return row ? toProject(row) : null;
    }

    function createProject({ name, description = "" }) {
        const id = crypto.randomUUID();
        const timestamp = now();
        database.prepare(`INSERT INTO projects (id, company_id, name, description, created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?)`).run(id, company_id, name.trim(), description, timestamp, timestamp);
        return getProject(id);
    }

    function updateProject(project_id, { name, description }) {
        const current = getProject(project_id);
        if (!current) {
            return null;
        }
        database.prepare("UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ? AND company_id = ?")
            .run(name?.trim() ?? current.name, description ?? current.description, now(), project_id, company_id);
        return getProject(project_id);
    }

    function deleteProject(project_id) {
        return database.prepare("DELETE FROM projects WHERE id = ? AND company_id = ?").run(project_id, company_id).changes === 1;
    }

    // ---------- categories ----------

    function listCategories(project_id) {
        return database.prepare(`SELECT * FROM categories WHERE project_id = ? AND company_id = ?
                                 ORDER BY sort_order, name COLLATE NOCASE, id`)
            .all(project_id, company_id).map(toCategory);
    }

    function getCategory(category_id) {
        const row = database.prepare("SELECT * FROM categories WHERE id = ? AND company_id = ?").get(category_id, company_id);
        return row ? toCategory(row) : null;
    }

    function createCategory(project_id, { name, parentId = null, sortOrder = 0 }) {
        const id = crypto.randomUUID();
        const timestamp = now();
        database.prepare(`INSERT INTO categories (id, company_id, project_id, parent_id, name, sort_order, created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, company_id, project_id, parentId, name.trim(), sortOrder, timestamp, timestamp);
        return getCategory(id);
    }

    function updateCategory(category_id, { name, parentId, sortOrder }) {
        const current = getCategory(category_id);
        if (!current) {
            return null;
        }
        database.prepare(`UPDATE categories SET name = ?, parent_id = ?, sort_order = ?, updated_at = ?
                          WHERE id = ? AND company_id = ?`)
            .run(
                name?.trim() ?? current.name,
                parentId === undefined ? current.parentId : parentId,
                sortOrder ?? current.sortOrder,
                now(), category_id, company_id
            );
        return getCategory(category_id);
    }

    function deleteCategory(category_id) {
        return database.prepare("DELETE FROM categories WHERE id = ? AND company_id = ?").run(category_id, company_id).changes === 1;
    }

    // ---------- layers ----------

    const LAYER_SELECT = `SELECT layers.*, (SELECT COUNT(*) FROM points WHERE points.layer_id = layers.id) AS point_count
                          FROM layers`;

    function listLayersOfProject(project_id) {
        return database.prepare(`${LAYER_SELECT}
                                 JOIN categories ON categories.id = layers.category_id
                                 WHERE categories.project_id = ? AND layers.company_id = ?
                                 ORDER BY layers.name COLLATE NOCASE, layers.id`)
            .all(project_id, company_id).map(toLayer);
    }

    function listLayersOfCategories(category_ids) {
        if (category_ids.length === 0) {
            return [];
        }
        // json_each keeps the id list a single bound parameter, whatever its length.
        return database.prepare(`${LAYER_SELECT}
                                 WHERE layers.category_id IN (SELECT value FROM json_each(?)) AND layers.company_id = ?
                                 ORDER BY layers.name COLLATE NOCASE, layers.id`)
            .all(JSON.stringify(category_ids), company_id).map(toLayer);
    }

    function getLayer(layer_id) {
        const row = database.prepare(`${LAYER_SELECT} WHERE layers.id = ? AND layers.company_id = ?`).get(layer_id, company_id);
        return row ? toLayer(row) : null;
    }

    const insert_point_statement = database.prepare(`
        INSERT INTO points (id, company_id, layer_id, longitude, latitude, height, source_x, source_y, source_z,
                            attributes_json, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    /**
     * Create a layer and all its points in one transaction.
     *
     * @param {{categoryId: string, name: string, sourceType: string, sourceFilename: string|null,
     *   sourceCrs: string, columns: object[], points: Array<{longitude: number, latitude: number,
     *   height: number|null, sourceX: number, sourceY: number, sourceZ: number|null, attributes: object}>}} layer
     * @returns {object} the created layer
     */
    function createLayerWithPoints(layer) {
        const layer_id = crypto.randomUUID();
        const timestamp = now();
        inTransaction(() => {
            database.prepare(`INSERT INTO layers (id, company_id, category_id, name, source_type, source_filename,
                                                  source_crs, columns_json, style_json, created_at, updated_at)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`)
                .run(layer_id, company_id, layer.categoryId, layer.name.trim(), layer.sourceType,
                    layer.sourceFilename, layer.sourceCrs, JSON.stringify(layer.columns), timestamp, timestamp);
            layer.points.forEach((point, index) => {
                insert_point_statement.run(crypto.randomUUID(), company_id, layer_id,
                    point.longitude, point.latitude, point.height ?? null,
                    point.sourceX, point.sourceY, point.sourceZ ?? null,
                    JSON.stringify(point.attributes ?? {}), index, timestamp, timestamp);
            });
        });
        return getLayer(layer_id);
    }

    function updateLayer(layer_id, { name, categoryId, style, columns }) {
        const current = getLayer(layer_id);
        if (!current) {
            return null;
        }
        database.prepare(`UPDATE layers SET name = ?, category_id = ?, style_json = ?, columns_json = ?, updated_at = ?
                          WHERE id = ? AND company_id = ?`)
            .run(
                name?.trim() ?? current.name,
                categoryId ?? current.categoryId,
                JSON.stringify(style ?? current.style),
                JSON.stringify(columns ?? current.columns),
                now(), layer_id, company_id
            );
        return getLayer(layer_id);
    }

    /**
     * Remove an attribute column from a layer and from all its points.
     *
     * Done in JS rather than json_remove() because SQLite JSON paths cannot
     * express every possible key (quotes, dots, brackets in column names).
     *
     * @param {string} layer_id — layer to change
     * @param {object[]} new_columns — the layer's columns without the removed one
     * @param {string} column_name — attribute key to remove from every point
     * @returns {object|null} updated layer, null when it does not exist
     */
    function removeLayerColumn(layer_id, new_columns, column_name) {
        if (!getLayer(layer_id)) {
            return null;
        }
        const timestamp = now();
        inTransaction(() => {
            const update_statement = database.prepare("UPDATE points SET attributes_json = ?, updated_at = ? WHERE id = ?");
            const rows = database.prepare("SELECT id, attributes_json FROM points WHERE layer_id = ? AND company_id = ?")
                .all(layer_id, company_id);
            for (const row of rows) {
                const attributes = JSON.parse(row.attributes_json);
                if (Object.hasOwn(attributes, column_name)) {
                    delete attributes[column_name];
                    update_statement.run(JSON.stringify(attributes), timestamp, row.id);
                }
            }
            database.prepare("UPDATE layers SET columns_json = ?, updated_at = ? WHERE id = ? AND company_id = ?")
                .run(JSON.stringify(new_columns), timestamp, layer_id, company_id);
        });
        return getLayer(layer_id);
    }

    function deleteLayer(layer_id) {
        return database.prepare("DELETE FROM layers WHERE id = ? AND company_id = ?").run(layer_id, company_id).changes === 1;
    }

    // ---------- points ----------

    function listPoints(layer_id) {
        return database.prepare("SELECT * FROM points WHERE layer_id = ? AND company_id = ? ORDER BY sort_order, id")
            .all(layer_id, company_id).map(toPoint);
    }

    function getPoint(point_id) {
        const row = database.prepare("SELECT * FROM points WHERE id = ? AND company_id = ?").get(point_id, company_id);
        return row ? toPoint(row) : null;
    }

    function createPoint(layer_id, point) {
        const id = crypto.randomUUID();
        const timestamp = now();
        const { next_order: next_order } = database.prepare(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM points WHERE layer_id = ?").get(layer_id);
        insert_point_statement.run(id, company_id, layer_id, point.longitude, point.latitude, point.height ?? null,
            point.sourceX, point.sourceY, point.sourceZ ?? null, JSON.stringify(point.attributes ?? {}),
            next_order, timestamp, timestamp);
        return getPoint(id);
    }

    /**
     * Replace a point's position and attributes (the caller merges changes).
     *
     * @param {string} point_id — point to update
     * @param {{longitude: number, latitude: number, height: number|null, sourceX: number,
     *   sourceY: number, sourceZ: number|null, attributes: object}} point — full new state
     * @returns {object|null} updated point
     */
    function updatePoint(point_id, point) {
        const changes = database.prepare(`UPDATE points SET longitude = ?, latitude = ?, height = ?, source_x = ?,
                                              source_y = ?, source_z = ?, attributes_json = ?, updated_at = ?
                                          WHERE id = ? AND company_id = ?`)
            .run(point.longitude, point.latitude, point.height ?? null, point.sourceX, point.sourceY,
                point.sourceZ ?? null, JSON.stringify(point.attributes), now(), point_id, company_id).changes;
        return changes === 1 ? getPoint(point_id) : null;
    }

    function deletePoint(point_id) {
        return database.prepare("DELETE FROM points WHERE id = ? AND company_id = ?").run(point_id, company_id).changes === 1;
    }

    // ---------- models ----------

    function listModelsOfProject(project_id) {
        return database.prepare(`SELECT models.* FROM models JOIN categories ON categories.id = models.category_id
                                 WHERE categories.project_id = ? AND models.company_id = ?
                                 ORDER BY models.name COLLATE NOCASE, models.id`)
            .all(project_id, company_id).map(toModel);
    }

    function getModel(model_id) {
        const row = database.prepare("SELECT * FROM models WHERE id = ? AND company_id = ?").get(model_id, company_id);
        return row ? toModel(row) : null;
    }

    /**
     * Name of the stored GLB of a model (internal; never sent to clients).
     * @param {string} model_id — model id
     * @returns {string|null} file name inside the models directory
     */
    function getModelStoredFilename(model_id) {
        return database.prepare("SELECT stored_filename FROM models WHERE id = ? AND company_id = ?")
            .get(model_id, company_id)?.stored_filename ?? null;
    }

    /**
     * Stored GLB names of every model below some categories, to delete their
     * files before a cascading delete removes the rows.
     * @param {string[]} category_ids — categories about to be deleted
     * @returns {string[]} stored file names
     */
    function listStoredFilenamesOfCategories(category_ids) {
        return database.prepare(`SELECT stored_filename FROM models
                                 WHERE category_id IN (SELECT value FROM json_each(?)) AND company_id = ?`)
            .all(JSON.stringify(category_ids), company_id).map((row) => row.stored_filename);
    }

    function createModel({ categoryId, name, storedFilename, originalFilename, sizeBytes }) {
        const id = crypto.randomUUID();
        const timestamp = now();
        database.prepare(`INSERT INTO models (id, company_id, category_id, name, stored_filename, original_filename,
                                              size_bytes, created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, company_id, categoryId, name.trim(), storedFilename, originalFilename, sizeBytes, timestamp, timestamp);
        return getModel(id);
    }

    function updateModel(model_id, changes) {
        const current = getModel(model_id);
        if (!current) {
            return null;
        }
        const merged = { ...current, ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) };
        database.prepare(`UPDATE models SET name = ?, category_id = ?, longitude = ?, latitude = ?, height_meters = ?,
                              heading_degrees = ?, pitch_degrees = ?, roll_degrees = ?, scale = ?, updated_at = ?
                          WHERE id = ? AND company_id = ?`)
            .run(merged.name.trim(), merged.categoryId, merged.longitude, merged.latitude, merged.heightMeters,
                merged.headingDegrees, merged.pitchDegrees, merged.rollDegrees, merged.scale, now(), model_id, company_id);
        return getModel(model_id);
    }

    function deleteModel(model_id) {
        return database.prepare("DELETE FROM models WHERE id = ? AND company_id = ?").run(model_id, company_id).changes === 1;
    }

    return {
        listProjects, getProject, createProject, updateProject, deleteProject,
        listCategories, getCategory, createCategory, updateCategory, deleteCategory,
        listLayersOfProject, listLayersOfCategories, getLayer, createLayerWithPoints, updateLayer,
        removeLayerColumn, deleteLayer,
        listPoints, getPoint, createPoint, updatePoint, deletePoint,
        listModelsOfProject, getModel, getModelStoredFilename, listStoredFilenamesOfCategories,
        createModel, updateModel, deleteModel,
    };
}
