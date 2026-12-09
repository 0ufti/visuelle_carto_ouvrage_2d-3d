/**
 * Domain errors. The central error handler (app.js) maps them to HTTP status
 * codes; their message is written for the end user, so it says what failed
 * and how to fix it, never internal details.
 */

/** Base class: an expected failure with an HTTP status and a stable code. */
export class AppError extends Error {
    /**
     * @param {number} status_code — HTTP status sent to the client
     * @param {string} code — stable machine-readable error code
     * @param {string} message — user-facing explanation
     * @param {object} [details] — extra JSON-safe data for the client (e.g. row errors)
     */
    constructor(status_code, code, message, details = undefined) {
        super(message);
        this.name = this.constructor.name;
        this.statusCode = status_code;
        this.code = code;
        this.details = details;
    }
}

export class NotFoundError extends AppError {
    /** @param {string} what — thing that was not found, e.g. "Project" */
    constructor(what) {
        super(404, "not_found", `${what} not found. It may have been deleted: reload the page.`);
    }
}

export class ValidationError extends AppError {
    /**
     * @param {string} message — what is invalid and how to fix it
     * @param {object} [details] — extra data, e.g. per-row problems
     */
    constructor(message, details = undefined) {
        super(400, "invalid_request", message, details);
    }
}

export class UnsupportedFileError extends AppError {
    /** @param {string} message — why the file is refused */
    constructor(message) {
        super(415, "unsupported_file", message);
    }
}

export class FileTooLargeError extends AppError {
    /** @param {string} message — which limit was exceeded */
    constructor(message) {
        super(413, "file_too_large", message);
    }
}
