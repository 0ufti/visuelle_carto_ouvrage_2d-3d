/**
 * Numbered schema migrations, applied in order inside one transaction each.
 *
 * Design notes:
 * - Every table carries company_id so phase 2 (multi-company accounts) only
 *   adds filtering in the data-access layer, not a schema rewrite. Phase 1
 *   uses the single company "local".
 * - Ids are opaque UUID strings (generated in JS with crypto.randomUUID()).
 * - Points keep both the WGS84 position used by the map and the original
 *   coordinates in the source CRS, so exports back to that CRS are lossless.
 * - Point attributes are a JSON object; the layer's column order and types
 *   live in layers.columns_json so exports reproduce the original columns.
 *
 * Never edit a migration that has shipped: append a new one.
 */

export const MIGRATIONS = [
    {
        version: 1,
        name: "initial schema",
        sql: `
            CREATE TABLE companies (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                created_at  TEXT NOT NULL
            );

            CREATE TABLE projects (
                id          TEXT PRIMARY KEY,
                company_id  TEXT NOT NULL REFERENCES companies(id),
                name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
                description TEXT NOT NULL DEFAULT '',
                created_by  TEXT,
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL
            );
            CREATE INDEX projects_company ON projects(company_id);

            -- Nested categories as an adjacency list; parent_id NULL = top level
            -- of the project. Cycles are refused in application code (tree.js).
            CREATE TABLE categories (
                id          TEXT PRIMARY KEY,
                company_id  TEXT NOT NULL REFERENCES companies(id),
                project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                parent_id   TEXT REFERENCES categories(id) ON DELETE CASCADE,
                name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
                sort_order  INTEGER NOT NULL DEFAULT 0,
                created_by  TEXT,
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL,
                CHECK (parent_id IS NULL OR parent_id <> id)
            );
            CREATE INDEX categories_project ON categories(project_id);
            CREATE INDEX categories_parent ON categories(parent_id);

            -- One layer per imported sheet / GPKG table (or created by hand).
            CREATE TABLE layers (
                id              TEXT PRIMARY KEY,
                company_id      TEXT NOT NULL REFERENCES companies(id),
                category_id     TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
                name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
                source_type     TEXT NOT NULL CHECK (source_type IN ('xlsx', 'gpkg', 'manual')),
                source_filename TEXT,
                source_crs      TEXT NOT NULL,
                columns_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(columns_json)),
                style_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(style_json)),
                created_by      TEXT,
                created_at      TEXT NOT NULL,
                updated_at      TEXT NOT NULL
            );
            CREATE INDEX layers_category ON layers(category_id);

            CREATE TABLE points (
                id              TEXT PRIMARY KEY,
                company_id      TEXT NOT NULL REFERENCES companies(id),
                layer_id        TEXT NOT NULL REFERENCES layers(id) ON DELETE CASCADE,
                longitude       REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
                latitude        REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
                height          REAL,
                source_x        REAL NOT NULL,
                source_y        REAL NOT NULL,
                source_z        REAL,
                attributes_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(attributes_json)),
                sort_order      INTEGER NOT NULL DEFAULT 0,
                created_by      TEXT,
                created_at      TEXT NOT NULL,
                updated_at      TEXT NOT NULL
            );
            CREATE INDEX points_layer ON points(layer_id, sort_order);

            -- A georeferenced 3D model (GLB stored on disk under a server-chosen
            -- name). Placement is edited in the app because models often arrive
            -- without a usable location.
            CREATE TABLE models (
                id                TEXT PRIMARY KEY,
                company_id        TEXT NOT NULL REFERENCES companies(id),
                category_id       TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
                name              TEXT NOT NULL CHECK (length(trim(name)) > 0),
                stored_filename   TEXT NOT NULL UNIQUE,
                original_filename TEXT NOT NULL,
                size_bytes        INTEGER NOT NULL CHECK (size_bytes > 0),
                longitude         REAL CHECK (longitude BETWEEN -180 AND 180),
                latitude          REAL CHECK (latitude BETWEEN -90 AND 90),
                height_meters     REAL NOT NULL DEFAULT 0,
                heading_degrees   REAL NOT NULL DEFAULT 0,
                pitch_degrees     REAL NOT NULL DEFAULT 0,
                roll_degrees      REAL NOT NULL DEFAULT 0,
                scale             REAL NOT NULL DEFAULT 1 CHECK (scale > 0),
                created_by        TEXT,
                created_at        TEXT NOT NULL,
                updated_at        TEXT NOT NULL
            );
            CREATE INDEX models_category ON models(category_id);
        `,
    },
];

/** Company used by every row in phase 1 (single user, no accounts). */
export const LOCAL_COMPANY_ID = "local";
