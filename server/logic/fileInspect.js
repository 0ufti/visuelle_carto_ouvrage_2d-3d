/**
 * Cheap checks on uploaded files before any parser touches them:
 * file-type detection by magic bytes, ZIP uncompressed size (zip-bomb guard
 * for .xlsx) and GLB structure (self-contained, no external URIs).
 *
 * Pure: they work on bytes the caller has already read.
 */

const SQLITE_MAGIC = "SQLite format 3\u0000";
const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const GLB_MAGIC = 0x46546c67; // "glTF" little-endian
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"

/**
 * Detect the kind of an uploaded file from its first bytes.
 *
 * @param {Uint8Array} head — at least the first 16 bytes of the file
 * @returns {"zip"|"sqlite"|"glb"|null} detected kind; null when unknown.
 *   An .xlsx is a ZIP, a .gpkg is an SQLite database.
 */
export function detectFileKind(head) {
    if (head.byteLength >= 16 && new TextDecoder("latin1").decode(head.subarray(0, 16)) === SQLITE_MAGIC) {
        return "sqlite";
    }
    if (head.byteLength >= 4) {
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const first_word = view.getUint32(0, true);
        if (first_word === ZIP_LOCAL_HEADER) {
            return "zip";
        }
        if (first_word === GLB_MAGIC) {
            return "glb";
        }
    }
    return null;
}

/**
 * Sum the declared uncompressed sizes of every entry of a ZIP archive.
 *
 * Reads the central directory at the end of the file. ZIP64 archives (sizes
 * stored as 0xFFFFFFFF) are reported as unbounded: a genuine spreadsheet that
 * needs ZIP64 is far beyond what this app imports anyway.
 *
 * @param {Uint8Array} archive — the complete ZIP file
 * @returns {{entryCount: number, uncompressedBytes: number}} uncompressedBytes is
 *   Infinity for ZIP64 or a damaged directory
 */
export function inspectZip(archive) {
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    // The end-of-central-directory record is 22 bytes plus a comment of up to 65535 bytes.
    const search_start = Math.max(0, archive.byteLength - 22 - 65535);
    let end_offset = -1;
    for (let offset = archive.byteLength - 22; offset >= search_start; offset--) {
        if (view.getUint32(offset, true) === ZIP_END_OF_CENTRAL_DIRECTORY) {
            end_offset = offset;
            break;
        }
    }
    if (end_offset === -1) {
        return { entryCount: 0, uncompressedBytes: Infinity };
    }
    const entry_count = view.getUint16(end_offset + 10, true);
    const directory_offset = view.getUint32(end_offset + 16, true);
    if (entry_count === 0xffff || directory_offset === 0xffffffff) {
        return { entryCount: entry_count, uncompressedBytes: Infinity };
    }

    let offset = directory_offset;
    let total = 0;
    for (let i = 0; i < entry_count; i++) {
        if (offset + 46 > archive.byteLength || view.getUint32(offset, true) !== ZIP_CENTRAL_DIRECTORY_ENTRY) {
            return { entryCount: entry_count, uncompressedBytes: Infinity };
        }
        const uncompressed_size = view.getUint32(offset + 24, true);
        if (uncompressed_size === 0xffffffff) {
            return { entryCount: entry_count, uncompressedBytes: Infinity };
        }
        total += uncompressed_size;
        const name_length = view.getUint16(offset + 28, true);
        const extra_length = view.getUint16(offset + 30, true);
        const comment_length = view.getUint16(offset + 32, true);
        offset += 46 + name_length + extra_length + comment_length;
    }
    return { entryCount: entry_count, uncompressedBytes: total };
}

/**
 * List the entries of a ZIP archive with where their compressed data starts.
 *
 * Sizes declared in a ZIP can lie, so callers use this to inflate each entry
 * themselves under a byte budget instead of trusting uncompressedSize.
 *
 * @param {Uint8Array} archive — the complete ZIP file
 * @returns {Array<{method: number, compressedSize: number, uncompressedSize: number, dataOffset: number}>|null}
 *   entries, or null for ZIP64 or a damaged archive
 */
export function listZipEntries(archive) {
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    const search_start = Math.max(0, archive.byteLength - 22 - 65535);
    let end_offset = -1;
    for (let offset = archive.byteLength - 22; offset >= search_start; offset--) {
        if (view.getUint32(offset, true) === ZIP_END_OF_CENTRAL_DIRECTORY) {
            end_offset = offset;
            break;
        }
    }
    if (end_offset === -1) {
        return null;
    }
    const entry_count = view.getUint16(end_offset + 10, true);
    let offset = view.getUint32(end_offset + 16, true);
    if (entry_count === 0xffff || offset === 0xffffffff) {
        return null;
    }
    const entries = [];
    for (let i = 0; i < entry_count; i++) {
        if (offset + 46 > archive.byteLength || view.getUint32(offset, true) !== ZIP_CENTRAL_DIRECTORY_ENTRY) {
            return null;
        }
        const method = view.getUint16(offset + 10, true);
        const compressed_size = view.getUint32(offset + 20, true);
        const uncompressed_size = view.getUint32(offset + 24, true);
        const local_header_offset = view.getUint32(offset + 42, true);
        if (compressed_size === 0xffffffff || uncompressed_size === 0xffffffff || local_header_offset === 0xffffffff) {
            return null;
        }
        if (local_header_offset + 30 > archive.byteLength || view.getUint32(local_header_offset, true) !== ZIP_LOCAL_HEADER) {
            return null;
        }
        const data_offset = local_header_offset + 30 +
            view.getUint16(local_header_offset + 26, true) + view.getUint16(local_header_offset + 28, true);
        if (data_offset + compressed_size > archive.byteLength) {
            return null;
        }
        entries.push({ method, compressedSize: compressed_size, uncompressedSize: uncompressed_size, dataOffset: data_offset });
        offset += 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    }
    return entries;
}

/**
 * Check that a GLB (binary glTF 2.0) file is well formed and self-contained.
 *
 * Self-contained means every buffer and image is either inside the GLB
 * binary chunk or a data: URI. External URIs are refused because the browser
 * would fetch them from wherever they point.
 *
 * @param {Uint8Array} file — the complete GLB file
 * @returns {{valid: true} | {valid: false, reason: string}}
 */
export function inspectGlb(file) {
    if (file.byteLength < 20) {
        return { valid: false, reason: "The file is too small to be a GLB model." };
    }
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    if (view.getUint32(0, true) !== GLB_MAGIC) {
        return { valid: false, reason: "This is not a GLB file (binary glTF). Export the model as .glb." };
    }
    if (view.getUint32(4, true) !== 2) {
        return { valid: false, reason: `GLB version ${view.getUint32(4, true)} is not supported: export as glTF 2.0.` };
    }
    if (view.getUint32(8, true) !== file.byteLength) {
        return { valid: false, reason: "The GLB file is truncated or damaged (declared length does not match)." };
    }
    const json_length = view.getUint32(12, true);
    if (view.getUint32(16, true) !== GLB_CHUNK_JSON || 20 + json_length > file.byteLength) {
        return { valid: false, reason: "The GLB file has no valid JSON chunk." };
    }

    let gltf;
    try {
        gltf = JSON.parse(new TextDecoder("utf-8").decode(file.subarray(20, 20 + json_length)));
    } catch {
        return { valid: false, reason: "The GLB JSON chunk cannot be read." };
    }
    if (gltf === null || typeof gltf !== "object") {
        return { valid: false, reason: "The GLB JSON chunk is not an object." };
    }
    for (const collection of ["buffers", "images"]) {
        const items = Array.isArray(gltf[collection]) ? gltf[collection] : [];
        for (const item of items) {
            if (item && typeof item.uri === "string" && !item.uri.startsWith("data:")) {
                return {
                    valid: false,
                    reason: `The model refers to an external file ("${item.uri.slice(0, 80)}"). ` +
                        "Re-export it as a single self-contained .glb (textures embedded).",
                };
            }
        }
    }
    return { valid: true };
}
