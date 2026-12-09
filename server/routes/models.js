/**
 * Routes for 3D models: upload, placement, file download, deletion.
 */

import fs from "node:fs";
import fsPromises from "node:fs/promises";

import { NotFoundError, UnsupportedFileError, ValidationError } from "../errors.js";
import { inspectGlb } from "../logic/fileInspect.js";
import { ID, NAME, idParams, strictObject } from "./schemas.js";

/**
 * @param {import("fastify").FastifyInstance} app — Fastify instance
 * @param {{repository: object, fileStore: object, config: object}} options — shared services
 */
export async function modelRoutes(app, { repository, fileStore, config }) {
    app.post("/api/categories/:categoryId/models", { schema: { params: idParams("categoryId") } }, async (request, reply) => {
        const category = repository.getCategory(request.params.categoryId);
        if (!category) throw new NotFoundError("Category");
        const upload = await request.file();
        if (!upload) throw new ValidationError("No file received.");
        const temp_path = await fileStore.receiveUpload(upload, config.maxUploadBytes);

        let stored_filename;
        try {
            const bytes = new Uint8Array(await fsPromises.readFile(temp_path));
            const verdict = inspectGlb(bytes);
            if (!verdict.valid) throw new UnsupportedFileError(verdict.reason);
            stored_filename = await fileStore.keepAsModel(temp_path);
            const original_filename = String(upload.filename ?? "model.glb").slice(0, 255);
            const name = original_filename.replace(/\.glb$/i, "").trim() || "Model";
            return reply.code(201).send(repository.createModel({
                categoryId: category.id, name, storedFilename: stored_filename,
                originalFilename: original_filename, sizeBytes: bytes.byteLength,
            }));
        } catch (error) {
            await fsPromises.rm(temp_path, { force: true });
            if (stored_filename) await fileStore.deleteModelFiles([stored_filename]);
            throw error;
        }
    });

    app.get("/api/models/:modelId", { schema: { params: idParams("modelId") } }, async (request) => {
        const model = repository.getModel(request.params.modelId);
        if (!model) throw new NotFoundError("Model");
        return model;
    });

    // Served by id from the database, never by a path taken from the URL.
    app.get("/api/models/:modelId/file", { schema: { params: idParams("modelId") } }, async (request, reply) => {
        const stored_filename = repository.getModelStoredFilename(request.params.modelId);
        if (!stored_filename) throw new NotFoundError("Model");
        const file_path = fileStore.modelPath(stored_filename);
        if (!fs.existsSync(file_path)) throw new NotFoundError("Model file");
        reply.header("Content-Type", "model/gltf-binary");
        reply.header("Cache-Control", "private, max-age=3600");
        return reply.send(fs.createReadStream(file_path));
    });

    app.patch("/api/models/:modelId", {
        schema: {
            params: idParams("modelId"),
            body: strictObject({
                name: NAME,
                categoryId: ID,
                longitude: { type: "number", minimum: -180, maximum: 180 },
                latitude: { type: "number", minimum: -90, maximum: 90 },
                heightMeters: { type: "number", minimum: -1000, maximum: 10000 },
                headingDegrees: { type: "number", minimum: -360, maximum: 360 },
                pitchDegrees: { type: "number", minimum: -360, maximum: 360 },
                rollDegrees: { type: "number", minimum: -360, maximum: 360 },
                scale: { type: "number", exclusiveMinimum: 0, maximum: 100000 },
            }),
        },
    }, async (request) => {
        if (request.body.categoryId && !repository.getCategory(request.body.categoryId)) {
            throw new NotFoundError("Target category");
        }
        const model = repository.updateModel(request.params.modelId, request.body);
        if (!model) throw new NotFoundError("Model");
        return model;
    });

    app.delete("/api/models/:modelId", { schema: { params: idParams("modelId") } }, async (request, reply) => {
        const stored_filename = repository.getModelStoredFilename(request.params.modelId);
        if (!stored_filename) throw new NotFoundError("Model");
        repository.deleteModel(request.params.modelId);
        await fileStore.deleteModelFiles([stored_filename]);
        return reply.code(204).send();
    });
}
