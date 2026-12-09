/**
 * Read an uploaded .xlsx into plain sheets: cleaned headers and records.
 *
 * The ZIP central directory is checked before exceljs inflates anything,
 * because exceljs holds the whole workbook in memory: a small file that
 * declares gigabytes of XML would otherwise exhaust the process.
 */

import fs from "node:fs/promises";
import zlib from "node:zlib";

import ExcelJS from "exceljs";

import { FileTooLargeError, UnsupportedFileError } from "../errors.js";
import { inspectZip, listZipEntries } from "../logic/fileInspect.js";
import { MAX_IMPORT_COLUMNS, MAX_IMPORT_ROWS, normalizeCellValue, normalizeHeaders } from "../logic/excelMapping.js";
import { restoreSpreadsheetValue } from "../logic/exportSanitize.js";

/** Largest total uncompressed size accepted for a workbook. */
export const MAX_XLSX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

/**
 * Read every worksheet of a workbook.
 *
 * The first non-empty row of each sheet is the header row. Empty sheets are
 * listed with no headers so the user sees why they cannot be imported.
 *
 * @param {string} file_path — path of the uploaded .xlsx
 * @returns {Promise<Array<{name: string, headers: string[],
 *   rows: Array<{rowNumber: number, record: Record<string, string|number|boolean|null>}>}>>}
 * @throws {FileTooLargeError} when the declared content or the sheet dimensions exceed the limits
 * @throws {UnsupportedFileError} when the file is not a readable .xlsx
 */
export async function readWorkbook(file_path) {
    const bytes = new Uint8Array(await fs.readFile(file_path));
    const too_large = () => new FileTooLargeError(
        `The workbook expands to more than ${MAX_XLSX_UNCOMPRESSED_BYTES / 1024 / 1024} MB: ` +
        "split it into smaller files or remove unused sheets."
    );
    if (inspectZip(bytes).uncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
        throw too_large();
    }
    verifyRealInflatedSize(bytes, too_large);

    const workbook = new ExcelJS.Workbook();
    try {
        await workbook.xlsx.load(bytes);
    } catch (error) {
        throw new UnsupportedFileError(
            "This file cannot be read as an Excel workbook (.xlsx). Old .xls files must be re-saved as .xlsx in Excel."
        );
    }

    const sheets = [];
    for (const worksheet of workbook.worksheets) {
        if (worksheet.rowCount > MAX_IMPORT_ROWS + 1 || worksheet.columnCount > MAX_IMPORT_COLUMNS) {
            throw new FileTooLargeError(
                `Sheet "${worksheet.name}" has ${worksheet.rowCount} rows × ${worksheet.columnCount} columns; ` +
                `the limit is ${MAX_IMPORT_ROWS} rows and ${MAX_IMPORT_COLUMNS} columns per sheet.`
            );
        }
        sheets.push(readWorksheet(worksheet));
    }
    return sheets;
}

/**
 * Inflate every entry under a shared byte budget and check it matches its
 * declared size.
 *
 * The declared sizes checked by inspectZip can lie: JSZip (inside exceljs)
 * only notices after inflating the whole entry, so a file claiming 1 KB could
 * still expand to gigabytes in memory. zlib's maxOutputLength stops early.
 *
 * @param {Uint8Array} bytes — the complete .xlsx
 * @param {() => Error} too_large — builds the error thrown when the budget is exceeded
 * @throws {FileTooLargeError|UnsupportedFileError} when the content is too large, damaged or uses an unknown compression
 */
function verifyRealInflatedSize(bytes, too_large) {
    const entries = listZipEntries(bytes);
    if (entries === null) {
        throw new UnsupportedFileError("This file cannot be read as an Excel workbook (.xlsx): the archive is damaged.");
    }
    let remaining_budget = MAX_XLSX_UNCOMPRESSED_BYTES;
    for (const entry of entries) {
        const compressed = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
        let real_size;
        if (entry.method === 0) {
            real_size = compressed.byteLength;
        } else if (entry.method === 8) {
            try {
                real_size = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining_budget) }).byteLength;
            } catch (error) {
                if (error instanceof RangeError || error.code === "ERR_BUFFER_TOO_LARGE") {
                    throw too_large();
                }
                throw new UnsupportedFileError("This file cannot be read as an Excel workbook (.xlsx): the archive is damaged.");
            }
        } else {
            throw new UnsupportedFileError(`This workbook uses an unsupported ZIP compression (method ${entry.method}).`);
        }
        if (real_size !== entry.uncompressedSize) {
            throw new UnsupportedFileError("This file cannot be read as an Excel workbook (.xlsx): declared and real sizes differ.");
        }
        remaining_budget -= real_size;
        if (remaining_budget < 0) {
            throw too_large();
        }
    }
}

/**
 * Convert one exceljs worksheet to headers and records.
 *
 * @param {ExcelJS.Worksheet} worksheet — loaded worksheet
 * @returns {{name: string, headers: string[], rows: Array<{rowNumber: number, record: object}>}}
 */
function readWorksheet(worksheet) {
    let header_row_number = null;
    let raw_headers = [];
    const rows = [];
    const column_count = worksheet.columnCount;

    worksheet.eachRow({ includeEmpty: false }, (row, row_number) => {
        // row.values is 1-based and sparse; normalise to a dense 0-based array.
        const values = [];
        for (let column = 1; column <= column_count; column++) {
            values.push(restoreSpreadsheetValue(normalizeCellValue(row.getCell(column).value)));
        }
        if (values.every((value) => value === null)) {
            return;
        }
        if (header_row_number === null) {
            header_row_number = row_number;
            raw_headers = values;
            return;
        }
        rows.push({ rowNumber: row_number, values });
    });

    if (header_row_number === null) {
        return { name: worksheet.name, headers: [], rows: [] };
    }
    // Drop trailing columns that have neither a header nor any value.
    let used_columns = raw_headers.length;
    while (used_columns > 0 && raw_headers[used_columns - 1] === null &&
        rows.every((row) => row.values[used_columns - 1] === null)) {
        used_columns -= 1;
    }
    const headers = normalizeHeaders(raw_headers.slice(0, used_columns));
    return {
        name: worksheet.name,
        headers,
        rows: rows.map(({ rowNumber: row_number, values }) => ({
            rowNumber: row_number,
            record: Object.fromEntries(headers.map((header, index) => [header, values[index] ?? null])),
        })),
    };
}
