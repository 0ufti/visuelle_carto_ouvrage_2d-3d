/**
 * Generate sample files in samples/ for trying the app by hand:
 * - reperes_lambert72.xlsx: survey points in Belgian Lambert 72 with French
 *   headers, a decimal-comma value, a formula-like text and one invalid row;
 * - points_wgs84.xlsx: GPS latitude/longitude points on two sheets;
 * - cube_10m.glb: a 10 m cube (self-contained GLB) to test model upload and
 *   placement.
 *
 * Usage: npm run samples
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ExcelJS from "exceljs";

const SAMPLES_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "samples");

/**
 * Write the Lambert 72 sample around a fictitious bridge in Brussels.
 * @param {string} file_path — output path
 */
async function writeLambertSample(file_path) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Repères");
    sheet.addRow(["Nom", "Coordonnée X", "Coordonnée Y", "Altitude", "Type", "Remarque", "Date contrôle"]);
    const rows = [
        ["P01", 149000.00, 170000.00, 15.20, "Pile", "Culée nord", new Date("2026-03-02")],
        ["P02", 149012.50, 170003.10, 15.35, "Pile", "", new Date("2026-03-02")],
        ["P03", "149 025,00", "170 006,20", "15,41", "Pile", "Valeurs avec virgule décimale", new Date("2026-03-03")],
        ["P04", 149037.50, 170009.30, 15.28, "Tablier", "=SOMME(A1:A3)", new Date("2026-03-03")],
        ["P05", 149050.00, 170012.40, 15.10, "Culée", "Culée sud", null],
        ["P06", "à mesurer", 170015.00, null, "Pile", "Ligne invalide (X non numérique)", null],
    ];
    for (const row of rows) {
        sheet.addRow(row);
    }
    await workbook.xlsx.writeFile(file_path);
}

/**
 * Write the WGS84 sample with two sheets.
 * @param {string} file_path — output path
 */
async function writeWgs84Sample(file_path) {
    const workbook = new ExcelJS.Workbook();
    const sensors = workbook.addWorksheet("Capteurs");
    sensors.addRow(["id", "latitude", "longitude", "capteur", "actif"]);
    sensors.addRow(["S1", 50.84041, 4.35455, "Inclinomètre", true]);
    sensors.addRow(["S2", 50.84045, 4.35470, "Fissuromètre", true]);
    sensors.addRow(["S3", 50.84050, 4.35490, "Température", false]);
    const photos = workbook.addWorksheet("Photos");
    photos.addRow(["Photo", "Lat", "Lon", "Commentaire"]);
    photos.addRow(["IMG_001", 50.84038, 4.35460, "Vue amont"]);
    photos.addRow(["IMG_002", 50.84052, 4.35500, "Vue aval"]);
    await workbook.xlsx.writeFile(file_path);
}

/**
 * Build a self-contained GLB holding a cube with per-face normals.
 *
 * glTF is Y-up; Cesium rotates it to Z-up when placing it on the globe.
 *
 * @param {number} size_meters — edge length
 * @returns {Buffer} GLB bytes
 */
function buildCubeGlb(size_meters) {
    const half = size_meters / 2;
    const faces = [
        { normal: [1, 0, 0], corners: [[half, -half, -half], [half, half, -half], [half, half, half], [half, -half, half]] },
        { normal: [-1, 0, 0], corners: [[-half, -half, half], [-half, half, half], [-half, half, -half], [-half, -half, -half]] },
        { normal: [0, 1, 0], corners: [[-half, half, -half], [-half, half, half], [half, half, half], [half, half, -half]] },
        { normal: [0, -1, 0], corners: [[-half, -half, half], [-half, -half, -half], [half, -half, -half], [half, -half, half]] },
        { normal: [0, 0, 1], corners: [[-half, -half, half], [half, -half, half], [half, half, half], [-half, half, half]] },
        { normal: [0, 0, -1], corners: [[half, -half, -half], [-half, -half, -half], [-half, half, -half], [half, half, -half]] },
    ];
    // Lift the cube so its base sits on the placement point.
    const positions = faces.flatMap((face) => face.corners.flatMap(([x, y, z]) => [x, y + half, z]));
    const normals = faces.flatMap((face) => face.corners.flatMap(() => face.normal));
    const indices = faces.flatMap((_, face_index) => {
        const base = face_index * 4;
        return [base, base + 1, base + 2, base, base + 2, base + 3];
    });

    const position_bytes = Buffer.from(new Float32Array(positions).buffer);
    const normal_bytes = Buffer.from(new Float32Array(normals).buffer);
    const index_bytes = Buffer.from(new Uint16Array(indices).buffer);
    const binary = Buffer.concat([position_bytes, normal_bytes, index_bytes]);
    const binary_padded = Buffer.concat([binary, Buffer.alloc((4 - (binary.length % 4)) % 4)]);

    const gltf = {
        asset: { version: "2.0", generator: "carto-ouvrages samples" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.55, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.8 } }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
        buffers: [{ byteLength: binary_padded.length }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: position_bytes.length, target: 34962 },
            { buffer: 0, byteOffset: position_bytes.length, byteLength: normal_bytes.length, target: 34962 },
            { buffer: 0, byteOffset: position_bytes.length + normal_bytes.length, byteLength: index_bytes.length, target: 34963 },
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3",
                min: [-half, 0, -half], max: [half, size_meters, half] },
            { bufferView: 1, componentType: 5126, count: normals.length / 3, type: "VEC3" },
            { bufferView: 2, componentType: 5123, count: indices.length, type: "SCALAR" },
        ],
    };
    const json = Buffer.from(JSON.stringify(gltf));
    const json_padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);

    const header = Buffer.alloc(12);
    const total_length = 12 + 8 + json_padded.length + 8 + binary_padded.length;
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total_length, 8);
    const json_chunk_header = Buffer.alloc(8);
    json_chunk_header.writeUInt32LE(json_padded.length, 0);
    json_chunk_header.writeUInt32LE(0x4e4f534a, 4);
    const binary_chunk_header = Buffer.alloc(8);
    binary_chunk_header.writeUInt32LE(binary_padded.length, 0);
    binary_chunk_header.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([header, json_chunk_header, json_padded, binary_chunk_header, binary_padded]);
}

fs.mkdirSync(SAMPLES_DIRECTORY, { recursive: true });
await writeLambertSample(path.join(SAMPLES_DIRECTORY, "reperes_lambert72.xlsx"));
await writeWgs84Sample(path.join(SAMPLES_DIRECTORY, "points_wgs84.xlsx"));
fs.writeFileSync(path.join(SAMPLES_DIRECTORY, "cube_10m.glb"), buildCubeGlb(10));
console.log(`Samples written to ${SAMPLES_DIRECTORY}`);
