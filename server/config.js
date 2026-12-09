/**
 * Application configuration: the only module that reads process.env.
 * Values are validated once at startup; a bad value stops the process with
 * the cause and the fix rather than failing later on the first request.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Parse an integer environment variable within bounds.
 *
 * @param {string} variable_name — name of the environment variable
 * @param {number} default_value — value used when the variable is unset or empty
 * @param {number} minimum — smallest accepted value (inclusive)
 * @param {number} maximum — largest accepted value (inclusive)
 * @returns {number} the parsed integer
 * @throws {Error} when the value is not an integer within [minimum, maximum]
 */
function readIntegerVariable(variable_name, default_value, minimum, maximum) {
    const raw_value = process.env[variable_name];
    if (raw_value === undefined || raw_value.trim() === "") {
        return default_value;
    }
    const parsed_value = Number(raw_value);
    if (!Number.isInteger(parsed_value) || parsed_value < minimum || parsed_value > maximum) {
        throw new Error(
            `${variable_name}="${raw_value}" is invalid: expected an integer between ${minimum} and ${maximum}. ` +
            `Fix it in your environment or .env file, or unset it to use ${default_value}.`
        );
    }
    return parsed_value;
}

/**
 * Build and validate the configuration from the environment.
 *
 * @returns {Readonly<{port: number, host: string, dataDirectory: string, databasePath: string,
 *   modelsDirectory: string, backupsDirectory: string, maxUploadBytes: number, projectRoot: string}>}
 * @throws {Error} when a variable is invalid
 */
export function loadConfig() {
    const port = readIntegerVariable("PORT", 3000, 1, 65535);
    const max_upload_megabytes = readIntegerVariable("MAX_UPLOAD_MB", 50, 1, 1024);
    const data_directory = path.resolve(PROJECT_ROOT, process.env.DATA_DIR?.trim() || "data");

    return Object.freeze({
        port,
        // Bound to loopback only: phase 1 has no authentication, so anything
        // reachable from the network would expose every project.
        host: "127.0.0.1",
        dataDirectory: data_directory,
        databasePath: path.join(data_directory, "carto.sqlite"),
        modelsDirectory: path.join(data_directory, "models"),
        backupsDirectory: path.join(data_directory, "backups"),
        maxUploadBytes: max_upload_megabytes * 1024 * 1024,
        projectRoot: PROJECT_ROOT,
    });
}
