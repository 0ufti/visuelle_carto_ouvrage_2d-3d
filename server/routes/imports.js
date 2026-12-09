/**
 * Routes for the two-step import (upload + preview, then commit).
 */

import fsPromises from "node:fs/promises";

import { AppError, NotFoundError, UnsupportedFileError, ValidationError } from "../errors.js";
import { detectFileKind } from "../logic/fileInspect.js";
import { buildImportLayers, previewImport, summarizeImport } from "../services/importService.js";
import { CRS_TEXT, ID, NAME, idParams, strictObject } from "./schemas.js";

const COLUMN_NAME = { type: "string", minLength: 1, maxLength: 200 };

/**
 * @param {import("fastify").FastifyInstance} app — Fastify instance
 * @param {{repository: object, fileStore: object, config: object}} options — shared services
 */
export async function importRoutes(app, { repository, fileStore, config }) {
    // Original file names of pending imports, shown in layer details. Kept in
    // memory only: after a restart the layer simply has no source file name.
    const original_filenames = new Map();

    app.post("/api/imports", async (request, reply) => {
        const upload = await request.file();
        if (!upload) throw new ValidationError("No file received.");
        const temp_path = await fileStore.receiveUpload(upload, config.maxUploadBytes);

        const kind = detectFileKind(await fileStore.readHead(temp_path));
        if (kind !== "zip" && kind !== "sqlite") {
            await fsPromises.rm(temp_path, { force: true });
            throw new UnsupportedFileError("Only Excel workbooks (.xlsx) and GeoPackages (.gpkg) can be imported.");
        }
        const import_id = await fileStore.keepAsImport(temp_path, kind);
        try {
            const preview = await previewImport(fileStore.findImport(import_id));
            original_filenames.set(import_id, String(upload.filename ?? "").slice(0, 255));
            return reply.code(201).send({ importId: import_id, filename: upload.filename, ...preview });
        } catch (error) {
            await fileStore.deleteImport(import_id);
            throw error;
        }
    });

    app.post("/api/imports/:importId/commit", {
        schema: {
            params: idParams("importId"),
            body: strictObject({
                categoryId: ID,
                skipInvalidRows: { type: "boolean" },
                layers: {
                    type: "array", minItems: 1, maxItems: 100,
                    items: strictObject({
                        source: { type: "string", minLength: 1, maxLength: 300 },
                        name: NAME,
                        crs: CRS_TEXT,
                        mapping: strictObject({ x: COLUMN_NAME, y: COLUMN_NAME, z: { anyOf: [COLUMN_NAME, { type: "null" }] } }, ["x", "y"]),
                    }, ["source", "name"]),
                },
            }, ["categoryId", "layers"]),
        },
    }, async (request, reply) => {
        const { importId: import_id } = request.params;
        const pending = fileStore.findImport(import_id);
        if (!pending) throw new NotFoundError("Import (it may have expired: upload the file again)");
        const category = repository.getCategory(request.body.categoryId);
        if (!category) throw new NotFoundError("Category");

        const built = await buildImportLayers(
            { ...pending, originalFilename: original_filenames.get(import_id) ?? null }, request.body.layers);
        const summary = summarizeImport(built);

        const empty = summary.find((entry) => entry.validCount === 0);
        if (empty) {
            throw new AppError(422, "no_valid_points", `"${empty.name}" has no valid point to import.`, { summary });
        }
        const total_errors = summary.reduce((sum, entry) => sum + entry.errorCount, 0);
        if (total_errors > 0 && request.body.skipInvalidRows !== true) {
            throw new AppError(422, "invalid_rows",
                `${total_errors} row(s) cannot be imported. Fix the file, or import again while skipping them.`, { summary });
        }

        const layers = built.map(({ layer }) => repository.createLayerWithPoints({ ...layer, categoryId: category.id }));
        await fileStore.deleteImport(import_id);
        original_filenames.delete(import_id);
        return reply.code(201).send({ layers, summary });
    });

    app.delete("/api/imports/:importId", { schema: { params: idParams("importId") } }, async (request, reply) => {
        await fileStore.deleteImport(request.params.importId);
        original_filenames.delete(request.params.importId);
        return reply.code(204).send();
    });
}
