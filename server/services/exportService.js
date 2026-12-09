/**
 * Gather the layers to export and produce the file.
 */

import fs from "node:fs/promises";

import { NotFoundError, ValidationError } from "../errors.js";
import { CrsError, resolveCrs } from "../logic/crs.js";
import { collectDescendantIds } from "../logic/tree.js";
import { writeGeoPackage } from "../io/gpkgWriter.js";
import { writeWorkbook } from "../io/xlsxWriter.js";

/**
 * Turn a name into something safe for a download file name.
 * @param {string} name — layer, category or project name
 * @returns {string} ASCII letters, digits, dashes and underscores only
 */
function fileSafe(name) {
    return String(name).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "").slice(0, 60) || "export";
}

/**
 * Produce an export file.
 *
 * @param {object} repository — data-access layer
 * @param {object} file_store — file store (for the temporary .gpkg)
 * @param {{format: "xlsx"|"gpkg", crs: string, layerId?: string, categoryId?: string,
 *   projectId?: string, recursive?: boolean}} request — what to export; exactly one of
 *   layerId / categoryId / projectId
 * @returns {Promise<{content: Buffer, filename: string, contentType: string}>}
 * @throws {ValidationError|NotFoundError} on a bad request
 */
export async function exportLayers(repository, file_store, request) {
    const scopes = ["layerId", "categoryId", "projectId"].filter((key) => request[key]);
    if (scopes.length !== 1) {
        throw new ValidationError("Choose exactly one thing to export: a layer, a category or a project.");
    }
    let target;
    try {
        target = resolveCrs(request.crs);
    } catch (error) {
        throw new ValidationError(error instanceof CrsError ? error.message : "Invalid coordinate system.");
    }
    if (request.format === "gpkg" && target.code === "CUSTOM") {
        throw new ValidationError("GeoPackage export needs an EPSG coordinate system: choose one from the list.");
    }

    let layers;
    let base_name;
    if (request.layerId) {
        const layer = repository.getLayer(request.layerId);
        if (!layer) throw new NotFoundError("Layer");
        layers = [layer];
        base_name = layer.name;
    } else if (request.categoryId) {
        const category = repository.getCategory(request.categoryId);
        if (!category) throw new NotFoundError("Category");
        const category_ids = request.recursive === false
            ? [category.id]
            : collectDescendantIds(repository.listCategories(category.projectId), category.id);
        layers = repository.listLayersOfCategories(category_ids);
        base_name = category.name;
    } else {
        const project = repository.getProject(request.projectId);
        if (!project) throw new NotFoundError("Project");
        layers = repository.listLayersOfProject(project.id);
        base_name = project.name;
    }
    if (layers.length === 0) {
        throw new ValidationError("There is no layer to export here.");
    }

    const layers_with_points = layers.map((layer) => ({ layer, points: repository.listPoints(layer.id) }));
    let content;
    try {
        if (request.format === "xlsx") {
            content = await writeWorkbook(layers_with_points, target);
        } else {
            const temp_path = file_store.newTempPath("gpkg");
            try {
                writeGeoPackage(temp_path, layers_with_points, target);
                content = await fs.readFile(temp_path);
            } finally {
                await fs.rm(temp_path, { force: true });
            }
        }
    } catch (error) {
        if (error instanceof CrsError) {
            throw new ValidationError(`Some points cannot be expressed in ${target.code}: ${error.message}`);
        }
        throw error;
    }

    const crs_suffix = target.code === "CUSTOM" ? "custom" : target.code.replace(":", "-");
    return {
        content,
        filename: `${fileSafe(base_name)}_${crs_suffix}.${request.format}`,
        contentType: request.format === "xlsx"
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : "application/geopackage+sqlite3",
    };
}
