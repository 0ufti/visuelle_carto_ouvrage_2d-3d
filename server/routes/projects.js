/**
 * Routes for projects and their category tree.
 */

import { NotFoundError, ValidationError } from "../errors.js";
import { buildCategoryTree, collectDescendantIds, validateCategoryMove, validateNewCategoryParent } from "../logic/tree.js";
import { ID, NAME, idParams, strictObject } from "./schemas.js";

/**
 * @param {import("fastify").FastifyInstance} app — Fastify instance
 * @param {{repository: object, fileStore: object}} options — shared services
 */
export async function projectRoutes(app, { repository, fileStore }) {
    app.get("/api/projects", async () => repository.listProjects());

    app.post("/api/projects", {
        schema: { body: strictObject({ name: NAME, description: { type: "string", maxLength: 5000 } }, ["name"]) },
    }, async (request, reply) => reply.code(201).send(repository.createProject(request.body)));

    app.patch("/api/projects/:projectId", {
        schema: {
            params: idParams("projectId"),
            body: strictObject({ name: NAME, description: { type: "string", maxLength: 5000 } }),
        },
    }, async (request) => {
        const project = repository.updateProject(request.params.projectId, request.body);
        if (!project) throw new NotFoundError("Project");
        return project;
    });

    app.delete("/api/projects/:projectId", { schema: { params: idParams("projectId") } }, async (request, reply) => {
        const { projectId: project_id } = request.params;
        if (!repository.getProject(project_id)) throw new NotFoundError("Project");
        const category_ids = repository.listCategories(project_id).map((category) => category.id);
        const model_files = repository.listStoredFilenamesOfCategories(category_ids);
        repository.deleteProject(project_id);
        await fileStore.deleteModelFiles(model_files);
        return reply.code(204).send();
    });

    // Everything the side panel needs to draw a project in one request.
    app.get("/api/projects/:projectId/tree", { schema: { params: idParams("projectId") } }, async (request) => {
        const project = repository.getProject(request.params.projectId);
        if (!project) throw new NotFoundError("Project");
        const { roots, orphans } = buildCategoryTree(repository.listCategories(project.id));
        return {
            project,
            categories: roots,
            orphanCategories: orphans,
            layers: repository.listLayersOfProject(project.id),
            models: repository.listModelsOfProject(project.id),
        };
    });

    app.post("/api/projects/:projectId/categories", {
        schema: {
            params: idParams("projectId"),
            body: strictObject({ name: NAME, parentId: { anyOf: [ID, { type: "null" }] }, sortOrder: { type: "integer" } }, ["name"]),
        },
    }, async (request, reply) => {
        const { projectId: project_id } = request.params;
        if (!repository.getProject(project_id)) throw new NotFoundError("Project");
        const parent_id = request.body.parentId ?? null;
        const verdict = validateNewCategoryParent(repository.listCategories(project_id), parent_id);
        if (!verdict.allowed) throw new ValidationError(verdict.reason);
        return reply.code(201).send(repository.createCategory(project_id, { ...request.body, parentId: parent_id }));
    });

    app.patch("/api/categories/:categoryId", {
        schema: {
            params: idParams("categoryId"),
            body: strictObject({ name: NAME, parentId: { anyOf: [ID, { type: "null" }] }, sortOrder: { type: "integer" } }),
        },
    }, async (request) => {
        const category = repository.getCategory(request.params.categoryId);
        if (!category) throw new NotFoundError("Category");
        if (request.body.parentId !== undefined) {
            const verdict = validateCategoryMove(repository.listCategories(category.projectId), category.id, request.body.parentId);
            if (!verdict.allowed) throw new ValidationError(verdict.reason);
        }
        return repository.updateCategory(category.id, request.body);
    });

    app.delete("/api/categories/:categoryId", { schema: { params: idParams("categoryId") } }, async (request, reply) => {
        const category = repository.getCategory(request.params.categoryId);
        if (!category) throw new NotFoundError("Category");
        const category_ids = collectDescendantIds(repository.listCategories(category.projectId), category.id);
        const model_files = repository.listStoredFilenamesOfCategories(category_ids);
        repository.deleteCategory(category.id);
        await fileStore.deleteModelFiles(model_files);
        return reply.code(204).send();
    });
}
