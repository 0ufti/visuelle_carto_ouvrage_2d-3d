/**
 * Write layers to an .xlsx workbook, one sheet per layer.
 */

import ExcelJS from "exceljs";

import { buildSheetLayout } from "../logic/exportLayout.js";
import { makeSheetName } from "../logic/exportSanitize.js";

/**
 * Build a workbook in memory.
 *
 * @param {Array<{layer: object, points: object[]}>} layers_with_points — layers to export, in order
 * @param {{code: string, definition: string}} target — resolved export CRS
 * @returns {Promise<Buffer>} the .xlsx file content
 */
export async function writeWorkbook(layers_with_points, target) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Carto ouvrages";
    workbook.created = new Date();
    const used_sheet_names = new Set();

    for (const { layer, points } of layers_with_points) {
        const { headers, rows } = buildSheetLayout(layer, points, target);
        const worksheet = workbook.addWorksheet(makeSheetName(layer.name, used_sheet_names));
        worksheet.addRow(headers).font = { bold: true };
        for (const row of rows) {
            worksheet.addRow(row);
        }
        worksheet.views = [{ state: "frozen", ySplit: 1 }];
        headers.forEach((header, index) => {
            worksheet.getColumn(index + 1).width = Math.min(40, Math.max(10, header.length + 2));
        });
    }
    if (layers_with_points.length === 0) {
        workbook.addWorksheet("Empty");
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
}
