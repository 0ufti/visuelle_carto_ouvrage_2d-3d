/**
 * Export route and the list of coordinate systems offered by the UI.
 */

import { CRS_PRESETS } from "../logic/crs.js";
import { exportLayers } from "../services/exportService.js";
import { CRS_TEXT, ID, strictObject } from "./schemas.js";

/**
 * @param {import("fastify").FastifyInstance} app — Fastify instance
 * @param {{repository: object, fileStore: object}} options — shared services
 */
export async function exportRoutes(app, { repository, fileStore }) {
    app.get("/api/crs-presets", async () => CRS_PRESETS.map(({ code, label }) => ({ code, label })));

    app.get("/api/export", {
        schema: {
            querystring: strictObject({
                format: { enum: ["xlsx", "gpkg"] },
                crs: CRS_TEXT,
                layerId: ID,
                categoryId: ID,
                projectId: ID,
                recursive: { type: "boolean" },
            }, ["format", "crs"]),
        },
    }, async (request, reply) => {
        const result = await exportLayers(repository, fileStore, request.query);
        reply.header("Content-Type", result.contentType);
        reply.header("Content-Disposition", `attachment; filename="${result.filename}"`);
        return reply.send(result.content);
    });
}
