/**
 * Routes for layers, their columns and their points (the in-app editing).
 */

import { NotFoundError, ValidationError } from "../errors.js";
import { validateAttributeChanges, validateNewColumn, COLUMN_TYPES } from "../logic/attributes.js";
import { CrsError, resolveCrs } from "../logic/crs.js";
import { resolvePointPosition } from "../logic/pointPosition.js";
import {
    FINITE_NUMBER, ID, NAME, NULLABLE_NUMBER, SCALAR, idParams, strictObject,
} from "./schemas.js";

const POSITION_PROPERTIES = {
    sourceX: FINITE_NUMBER, sourceY: FINITE_NUMBER, sourceZ: NULLABLE_NUMBER,
    longitude: { type: "number", minimum: -180, maximum: 180 },
    latitude: { type: "number", minimum: -90, maximum: 90 },
    height: NULLABLE_NUMBER,
};
const ATTRIBUTES = { type: "object", maxProperties: 500, additionalProperties: SCALAR };

/**
 * @param {import("fastify").FastifyInstance} app — Fastify instance
 * @param {{repository: object}} options — shared services
 */
export async function layerRoutes(app, { repository }) {
    /**
     * Load a layer or fail with 404.
     * @param {string} layer_id — layer id
     * @returns {object} the layer
     */
    function requireLayer(layer_id) {
        const layer = repository.getLayer(layer_id);
        if (!layer) throw new NotFoundError("Layer");
        return layer;
    }

    /**
     * Compute a position in the layer's CRS, turning failures into 400s.
     * @param {object} layer — the point's layer
     * @param {object|null} current — stored point, null when creating
     * @param {object} changes — requested position changes
     * @returns {object} full position
     */
    function positionFor(layer, current, changes) {
        try {
            return resolvePointPosition(current, changes, resolveCrs(layer.sourceCrs).definition);
        } catch (error) {
            throw new ValidationError(error instanceof CrsError ? error.message : error.message);
        }
    }

    /**
     * Refuse attribute changes that do not fit the layer's columns.
     * @param {object} layer — target layer
     * @param {Record<string, unknown>} attributes — requested changes
     */
    function checkAttributes(layer, attributes) {
        const problems = validateAttributeChanges(layer.columns, attributes);
        if (problems.length > 0) throw new ValidationError(problems.join(" "), { problems });
    }

    app.get("/api/layers/:layerId", { schema: { params: idParams("layerId") } },
        async (request) => requireLayer(request.params.layerId));

    app.patch("/api/layers/:layerId", {
        schema: {
            params: idParams("layerId"),
            body: strictObject({
                name: NAME,
                categoryId: ID,
                style: { type: "object", maxProperties: 20, additionalProperties: SCALAR },
            }),
        },
    }, async (request) => {
        requireLayer(request.params.layerId);
        if (request.body.categoryId && !repository.getCategory(request.body.categoryId)) {
            throw new NotFoundError("Target category");
        }
        return repository.updateLayer(request.params.layerId, request.body);
    });

    app.delete("/api/layers/:layerId", { schema: { params: idParams("layerId") } }, async (request, reply) => {
        if (!repository.deleteLayer(request.params.layerId)) throw new NotFoundError("Layer");
        return reply.code(204).send();
    });

    app.post("/api/layers/:layerId/columns", {
        schema: {
            params: idParams("layerId"),
            body: strictObject({ name: { type: "string", maxLength: 200 }, type: { enum: COLUMN_TYPES } }, ["name", "type"]),
        },
    }, async (request, reply) => {
        const layer = requireLayer(request.params.layerId);
        const problems = validateNewColumn(layer.columns, request.body.name, request.body.type);
        if (problems.length > 0) throw new ValidationError(problems.join(" "));
        const columns = [...layer.columns, { name: request.body.name.trim(), type: request.body.type, role: null }];
        return reply.code(201).send(repository.updateLayer(layer.id, { columns }));
    });

    app.delete("/api/layers/:layerId/columns/:columnName", {
        schema: {
            params: strictObject({ layerId: ID, columnName: { type: "string", minLength: 1, maxLength: 200 } }, ["layerId", "columnName"]),
        },
    }, async (request) => {
        const layer = requireLayer(request.params.layerId);
        const column = layer.columns.find((candidate) => candidate.name === request.params.columnName);
        if (!column) throw new NotFoundError("Column");
        if (column.role) throw new ValidationError("Coordinate columns cannot be removed.");
        const columns = layer.columns.filter((candidate) => candidate !== column);
        return repository.removeLayerColumn(layer.id, columns, column.name);
    });

    app.get("/api/layers/:layerId/points", { schema: { params: idParams("layerId") } }, async (request) => {
        requireLayer(request.params.layerId);
        return repository.listPoints(request.params.layerId);
    });

    app.post("/api/layers/:layerId/points", {
        schema: {
            params: idParams("layerId"),
            body: strictObject({ ...POSITION_PROPERTIES, attributes: ATTRIBUTES }),
        },
    }, async (request, reply) => {
        const layer = requireLayer(request.params.layerId);
        const { attributes = {}, ...changes } = request.body;
        checkAttributes(layer, attributes);
        const position = positionFor(layer, null, changes);
        const full_attributes = Object.fromEntries(
            layer.columns.filter((column) => !column.role).map((column) => [column.name, Object.hasOwn(attributes, column.name) ? attributes[column.name] : null]));
        return reply.code(201).send(repository.createPoint(layer.id, { ...position, attributes: full_attributes }));
    });

    app.patch("/api/points/:pointId", {
        schema: {
            params: idParams("pointId"),
            body: strictObject({ ...POSITION_PROPERTIES, attributes: ATTRIBUTES }),
        },
    }, async (request) => {
        const point = repository.getPoint(request.params.pointId);
        if (!point) throw new NotFoundError("Point");
        const layer = requireLayer(point.layerId);
        const { attributes = {}, ...changes } = request.body;
        checkAttributes(layer, attributes);
        const position = positionFor(layer, point, changes);
        return repository.updatePoint(point.id, { ...position, attributes: { ...point.attributes, ...attributes } });
    });

    app.delete("/api/points/:pointId", { schema: { params: idParams("pointId") } }, async (request, reply) => {
        if (!repository.deletePoint(request.params.pointId)) throw new NotFoundError("Point");
        return reply.code(204).send();
    });
}
