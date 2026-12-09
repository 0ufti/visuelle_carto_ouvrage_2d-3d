/**
 * Files on disk: pending imports, stored 3D models and temporary exports.
 *
 * File names are always chosen by the server (UUID + fixed extension), never
 * taken from the upload, so a crafted name cannot escape the data folder.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { FileTooLargeError } from "../errors.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IMPORT_EXTENSIONS = { zip: "xlsx", sqlite: "gpkg" };

/**
 * Create the file store over the configured directories.
 *
 * @param {{dataDirectory: string, modelsDirectory: string}} config — loaded configuration
 * @returns {object} file store functions
 */
export function createFileStore(config) {
    const imports_directory = path.join(config.dataDirectory, "imports");
    const temp_directory = path.join(config.dataDirectory, "tmp");
    for (const directory of [imports_directory, temp_directory, config.modelsDirectory]) {
        fs.mkdirSync(directory, { recursive: true });
    }

    /**
     * Stream a multipart file to a new temporary file.
     *
     * @param {{file: NodeJS.ReadableStream & {truncated?: boolean}}} multipart_file — from request.file()
     * @param {number} max_bytes — limit used in the error message
     * @returns {Promise<string>} path of the temporary file
     * @throws {FileTooLargeError} when the upload hit the size limit (the partial file is deleted)
     */
    async function receiveUpload(multipart_file, max_bytes) {
        const temp_path = path.join(temp_directory, `${crypto.randomUUID()}.upload`);
        try {
            await pipeline(multipart_file.file, fs.createWriteStream(temp_path));
        } catch (error) {
            await fsPromises.rm(temp_path, { force: true });
            throw error;
        }
        if (multipart_file.file.truncated) {
            await fsPromises.rm(temp_path, { force: true });
            throw new FileTooLargeError(`The file is larger than ${Math.round(max_bytes / 1024 / 1024)} MB.`);
        }
        return temp_path;
    }

    /**
     * Read the first bytes of a file (for magic-byte detection).
     *
     * @param {string} file_path — file to read
     * @param {number} [length] — number of bytes
     * @returns {Promise<Uint8Array>} the bytes read (may be shorter for tiny files)
     */
    async function readHead(file_path, length = 16) {
        const handle = await fsPromises.open(file_path, "r");
        try {
            const buffer = Buffer.alloc(length);
            const { bytesRead: bytes_read } = await handle.read(buffer, 0, length, 0);
            return new Uint8Array(buffer.subarray(0, bytes_read));
        } finally {
            await handle.close();
        }
    }

    /**
     * Move an upload into the pending-imports folder.
     *
     * @param {string} temp_path — uploaded file
     * @param {"zip"|"sqlite"} kind — detected kind
     * @returns {Promise<string>} the new import id
     */
    async function keepAsImport(temp_path, kind) {
        const import_id = crypto.randomUUID();
        await fsPromises.rename(temp_path, path.join(imports_directory, `${import_id}.${IMPORT_EXTENSIONS[kind]}`));
        return import_id;
    }

    /**
     * Locate a pending import.
     *
     * @param {string} import_id — id returned by keepAsImport
     * @returns {{path: string, format: "xlsx"|"gpkg"}|null} null when unknown or expired
     */
    function findImport(import_id) {
        if (!UUID_PATTERN.test(import_id)) {
            return null;
        }
        for (const format of Object.values(IMPORT_EXTENSIONS)) {
            const candidate = path.join(imports_directory, `${import_id}.${format}`);
            if (fs.existsSync(candidate)) {
                return { path: candidate, format };
            }
        }
        return null;
    }

    /**
     * Delete a pending import, if it exists.
     * @param {string} import_id — import to delete
     */
    async function deleteImport(import_id) {
        const found = findImport(import_id);
        if (found) {
            await fsPromises.rm(found.path, { force: true });
        }
    }

    /**
     * Move an uploaded GLB into the models folder.
     *
     * @param {string} temp_path — validated GLB upload
     * @returns {Promise<string>} the stored file name
     */
    async function keepAsModel(temp_path) {
        const stored_filename = `${crypto.randomUUID()}.glb`;
        await fsPromises.rename(temp_path, path.join(config.modelsDirectory, stored_filename));
        return stored_filename;
    }

    /**
     * Absolute path of a stored model file.
     *
     * @param {string} stored_filename — name from the database
     * @returns {string} path inside the models folder
     * @throws {Error} when the name is not one the store generates
     */
    function modelPath(stored_filename) {
        if (!/^[0-9a-f-]{36}\.glb$/.test(stored_filename)) {
            throw new Error(`Unexpected stored model name ${JSON.stringify(stored_filename)}.`);
        }
        return path.join(config.modelsDirectory, stored_filename);
    }

    /**
     * Delete stored model files; missing files are ignored.
     * @param {string[]} stored_filenames — names from the database
     */
    async function deleteModelFiles(stored_filenames) {
        await Promise.all(stored_filenames.map((name) => fsPromises.rm(modelPath(name), { force: true })));
    }

    /**
     * A fresh path for a temporary export file.
     * @param {string} extension — file extension without the dot
     * @returns {string} path inside the temp folder
     */
    function newTempPath(extension) {
        return path.join(temp_directory, `${crypto.randomUUID()}.${extension}`);
    }

    /**
     * Delete pending imports and temp files older than max_age_milliseconds.
     *
     * @param {number} now_milliseconds — current time (Date.now())
     * @param {number} max_age_milliseconds — age after which files are removed
     * @returns {Promise<number>} number of files removed
     */
    async function removeStaleFiles(now_milliseconds, max_age_milliseconds) {
        let removed = 0;
        for (const directory of [imports_directory, temp_directory]) {
            for (const name of await fsPromises.readdir(directory)) {
                const file_path = path.join(directory, name);
                try {
                    const stats = await fsPromises.stat(file_path);
                    if (now_milliseconds - stats.mtimeMs > max_age_milliseconds) {
                        await fsPromises.rm(file_path, { force: true });
                        removed += 1;
                    }
                } catch {
                    // A file removed concurrently is not an error.
                }
            }
        }
        return removed;
    }

    return {
        receiveUpload, readHead, keepAsImport, findImport, deleteImport,
        keepAsModel, modelPath, deleteModelFiles, newTempPath, removeStaleFiles,
    };
}
