/**
 * Fastify application factory: security guards, static files and routes.
 * Kept separate from index.js so tests can build an app on a temp database.
 */

import path from "node:path";

import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";

import { AppError } from "./errors.js";
import { LOCAL_COMPANY_ID } from "./db/migrations.js";
import { createRepository } from "./db/repository.js";
import { createFileStore } from "./io/fileStore.js";
import { CrsError } from "./logic/crs.js";
import { GpkgGeometryError } from "./logic/gpkgGeometry.js";
import { exportRoutes } from "./routes/exports.js";
import { importRoutes } from "./routes/imports.js";
import { layerRoutes } from "./routes/layers.js";
import { modelRoutes } from "./routes/models.js";
import { projectRoutes } from "./routes/projects.js";

/** JSON bodies are small edits; files go through multipart with their own limit. */
const JSON_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
const STALE_FILE_AGE_MILLISECONDS = 24 * 60 * 60 * 1000;
const STALE_FILE_SWEEP_MILLISECONDS = 60 * 60 * 1000;

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// CesiumJS needs 'unsafe-eval' for its shader/worker code paths and blob:
// workers; inline scripts stay forbidden, which is what blocks stored XSS.
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-eval'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://tile.openstreetmap.org",
    "connect-src 'self' data: blob: https://tile.openstreetmap.org",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
].join("; ");

/**
 * Decide whether a request's Host / Origin headers are acceptable.
 *
 * Host must be localhost or 127.0.0.1 on our port (blocks DNS rebinding).
 * State-changing requests must carry an Origin equal to our own (blocks
 * cross-site requests from other pages open in the same browser).
 *
 * @param {{method: string, host: string|undefined, origin: string|undefined}} request_headers
 * @param {number} port — port the app listens on
 * @returns {{allowed: true} | {allowed: false, reason: string}}
 */
export function checkRequestOrigin(request_headers, port) {
    const allowed_hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
    if (!request_headers.host || !allowed_hosts.has(request_headers.host.toLowerCase())) {
        return { allowed: false, reason: "Unexpected Host header." };
    }
    if (STATE_CHANGING_METHODS.has(String(request_headers.method).toUpperCase())) {
        const allowed_origins = new Set([...allowed_hosts].map((host) => `http://${host}`));
        if (!request_headers.origin || !allowed_origins.has(request_headers.origin.toLowerCase())) {
            return { allowed: false, reason: "Cross-origin request refused." };
        }
    }
    return { allowed: true };
}

/**
 * Build the Fastify app.
 *
 * @param {{port: number, maxUploadBytes: number, projectRoot: string, dataDirectory: string,
 *   modelsDirectory: string}} config — loaded configuration
 * @param {import("node:sqlite").DatabaseSync} database — open, migrated database
 * @param {{logger?: boolean|object}} [options] — Fastify logger setting (tests pass false)
 * @returns {Promise<import("fastify").FastifyInstance>} the app, ready to listen or inject
 */
export async function buildApp(config, database, options = {}) {
    const app = Fastify({
        logger: options.logger ?? { level: "info" },
        bodyLimit: JSON_BODY_LIMIT_BYTES,
        ajv: { customOptions: { removeAdditional: false, allowUnionTypes: true } },
    });

    app.addHook("onRequest", async (request, reply) => {
        const verdict = checkRequestOrigin(
            { method: request.method, host: request.headers.host, origin: request.headers.origin },
            config.port
        );
        if (!verdict.allowed) {
            request.log.warn({ host: request.headers.host, origin: request.headers.origin }, verdict.reason);
            return reply.code(403).send({ error: "forbidden", message: verdict.reason });
        }
    });

    app.addHook("onSend", async (request, reply, payload) => {
        reply.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("Referrer-Policy", "no-referrer");
        return payload;
    });

    app.setErrorHandler((error, request, reply) => {
        if (error instanceof AppError) {
            return reply.code(error.statusCode).send({ error: error.code, message: error.message, details: error.details });
        }
        if (error instanceof CrsError || error instanceof GpkgGeometryError) {
            return reply.code(400).send({ error: "invalid_request", message: error.message });
        }
        if (error.validation) {
            return reply.code(400).send({ error: "invalid_request", message: error.message });
        }
        if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
            return reply.code(error.statusCode).send({ error: "invalid_request", message: error.message });
        }
        // Details go to the log only; the browser gets a generic message.
        request.log.error(error);
        return reply.code(500).send({ error: "internal_error", message: "Unexpected server error. See the server log." });
    });

    await app.register(fastifyStatic, { root: path.join(config.projectRoot, "public"), prefix: "/" });
    await app.register(fastifyStatic, {
        root: path.join(config.projectRoot, "node_modules", "cesium", "Build", "Cesium"),
        prefix: "/vendor/cesium/",
        decorateReply: false,
    });

    app.get("/api/health", async () => {
        const { user_version: schema_version } = database.prepare("PRAGMA user_version").get();
        return { status: "ok", schemaVersion: schema_version };
    });

    await app.register(fastifyMultipart, {
        limits: { fileSize: config.maxUploadBytes, files: 1, fields: 10, fieldSize: 10000 },
    });

    const services = {
        // Phase 1: one local company. Phase 2 creates a repository per authenticated request.
        repository: createRepository(database, LOCAL_COMPANY_ID),
        fileStore: createFileStore(config),
        config,
    };
    await app.register(projectRoutes, services);
    await app.register(layerRoutes, services);
    await app.register(importRoutes, services);
    await app.register(modelRoutes, services);
    await app.register(exportRoutes, services);

    // Abandoned imports (wizard closed without committing) and leftover temp files.
    const sweepStaleFiles = async () => {
        try {
            const removed = await services.fileStore.removeStaleFiles(Date.now(), STALE_FILE_AGE_MILLISECONDS);
            if (removed > 0) app.log.info({ removed }, "Removed stale import/temp files");
        } catch (error) {
            app.log.warn({ err: error }, "Stale file sweep failed; will retry");
        }
    };
    let sweep_timer = null;
    app.addHook("onReady", async () => {
        await sweepStaleFiles();
        sweep_timer = setInterval(sweepStaleFiles, STALE_FILE_SWEEP_MILLISECONDS);
        sweep_timer.unref();
    });
    app.addHook("onClose", async () => clearInterval(sweep_timer));

    return app;
}
