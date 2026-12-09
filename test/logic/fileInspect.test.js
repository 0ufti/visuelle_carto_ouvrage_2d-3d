import { describe, it } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";

import { detectFileKind, inspectZip, inspectGlb } from "../../server/logic/fileInspect.js";

/** Build a ZIP of stored (uncompressed) entries; sizes are declared in the central directory. */
function make_zip(entries, { comment = "", declared_sizes = null } = {}) {
    const parts = [];
    const central = [];
    let offset = 0;
    entries.forEach(({ name, data }, index) => {
        const name_bytes = Buffer.from(name);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name_bytes.length, 26);
        parts.push(local, name_bytes, data);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0);
        entry.writeUInt32LE(data.length, 20);
        entry.writeUInt32LE(declared_sizes ? declared_sizes[index] : data.length, 24);
        entry.writeUInt16LE(name_bytes.length, 28);
        entry.writeUInt32LE(offset, 42);
        central.push(entry, name_bytes);
        offset += local.length + name_bytes.length + data.length;
    });
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(Buffer.byteLength(comment), 20);
    return Buffer.concat([...parts, directory, end, Buffer.from(comment)]);
}

/** Build a GLB from a JSON string, with a correct header unless overridden. */
function make_glb(json_text, { magic = 0x46546c67, version = 2, total = null, chunk_type = 0x4e4f534a, json_length = null } = {}) {
    const json_bytes = Buffer.from(json_text);
    const padded = Buffer.concat([json_bytes, Buffer.alloc((4 - (json_bytes.length % 4)) % 4, 0x20)]);
    const header = Buffer.alloc(20);
    header.writeUInt32LE(magic, 0);
    header.writeUInt32LE(version, 4);
    header.writeUInt32LE(total ?? 20 + padded.length, 8);
    header.writeUInt32LE(json_length ?? padded.length, 12);
    header.writeUInt32LE(chunk_type, 16);
    return Buffer.concat([header, padded]);
}

describe("detectFileKind", () => {
    it("detects SQLite by its 16-byte magic", () => {
        const head = Buffer.concat([Buffer.from("SQLite format 3\u0000"), Buffer.alloc(84)]);
        assert.equal(detectFileKind(head), "sqlite");
    });

    it("does not detect SQLite when the magic is truncated or wrong", () => {
        assert.equal(detectFileKind(Buffer.from("SQLite format 3")), null);
        assert.equal(detectFileKind(Buffer.from("SQLite format 4\u0000")), null);
    });

    it("detects a ZIP local file header, also with exactly 4 bytes", () => {
        assert.equal(detectFileKind(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0])), "zip");
        assert.equal(detectFileKind(Buffer.from([0x50, 0x4b, 0x03, 0x04])), "zip");
    });

    it("detects a GLB by its glTF magic", () => {
        assert.equal(detectFileKind(Buffer.from("glTF\u0002\u0000\u0000\u0000")), "glb");
    });

    it("returns null for short, empty and unknown input", () => {
        assert.equal(detectFileKind(new Uint8Array(0)), null);
        assert.equal(detectFileKind(Buffer.from([0x50, 0x4b, 0x03])), null);
        assert.equal(detectFileKind(Buffer.from("%PDF-1.7 something")), null);
        assert.equal(detectFileKind(Buffer.from("PK\u0005\u0006")), null);
    });

    it("works on a subarray with a non-zero byte offset", () => {
        const big = Buffer.concat([Buffer.from("xxxx"), Buffer.from("glTF1234")]);
        assert.equal(detectFileKind(big.subarray(4)), "glb");
    });
});

describe("inspectZip", () => {
    it("sums the declared uncompressed sizes of a hand-made archive", () => {
        const zip = make_zip([
            { name: "a.txt", data: Buffer.alloc(100) },
            { name: "dir/b.txt", data: Buffer.alloc(2500) },
            { name: "empty", data: Buffer.alloc(0) },
        ]);
        assert.deepEqual(inspectZip(zip), { entryCount: 3, uncompressedBytes: 2600 });
    });

    it("reports a declared size larger than the stored data (zip bomb header)", () => {
        const zip = make_zip([{ name: "bomb", data: Buffer.alloc(10) }], { declared_sizes: [4_000_000_000] });
        assert.deepEqual(inspectZip(zip), { entryCount: 1, uncompressedBytes: 4_000_000_000 });
    });

    it("reads a real .xlsx written by exceljs", async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet("Sheet1").addRow(["a", 1, true]);
        const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
        assert.equal(detectFileKind(buffer), "zip");
        const result = inspectZip(buffer);
        assert.ok(result.entryCount >= 4);
        assert.ok(Number.isFinite(result.uncompressedBytes));
        assert.ok(result.uncompressedBytes > 1000);
    });

    it("finds the end record behind an archive comment", () => {
        const zip = make_zip([{ name: "a", data: Buffer.alloc(42) }], { comment: "hello comment" });
        assert.deepEqual(inspectZip(zip), { entryCount: 1, uncompressedBytes: 42 });
    });

    it("finds the end record behind the maximum 65535-byte comment", () => {
        const zip = make_zip([{ name: "a", data: Buffer.alloc(7) }], { comment: "c".repeat(65535) });
        assert.deepEqual(inspectZip(zip), { entryCount: 1, uncompressedBytes: 7 });
    });

    it("reports Infinity when there is no end-of-central-directory record", () => {
        const expected = { entryCount: 0, uncompressedBytes: Infinity };
        assert.deepEqual(inspectZip(Buffer.from("PK\u0003\u0004 not really a zip at all, just text padding")), expected);
        assert.deepEqual(inspectZip(new Uint8Array(0)), expected);
        assert.deepEqual(inspectZip(Buffer.alloc(10)), expected);
    });

    it("reports Infinity for ZIP64 markers in the end record", () => {
        const zip = make_zip([{ name: "a", data: Buffer.alloc(1) }]);
        const count_marker = Buffer.from(zip);
        count_marker.writeUInt16LE(0xffff, count_marker.length - 22 + 10);
        assert.equal(inspectZip(count_marker).uncompressedBytes, Infinity);
        const offset_marker = Buffer.from(zip);
        offset_marker.writeUInt32LE(0xffffffff, offset_marker.length - 22 + 16);
        assert.equal(inspectZip(offset_marker).uncompressedBytes, Infinity);
    });

    it("reports Infinity for a ZIP64 entry size marker", () => {
        const zip = make_zip([{ name: "a", data: Buffer.alloc(1) }], { declared_sizes: [0xffffffff] });
        assert.equal(inspectZip(zip).uncompressedBytes, Infinity);
    });

    it("reports Infinity when the central directory is damaged", () => {
        const zip = make_zip([{ name: "a", data: Buffer.alloc(5) }, { name: "b", data: Buffer.alloc(5) }]);
        const end_start = zip.length - 22;
        const bad_offset = Buffer.from(zip);
        bad_offset.writeUInt32LE(3, end_start + 16);
        assert.equal(inspectZip(bad_offset).uncompressedBytes, Infinity);
        const beyond = Buffer.from(zip);
        beyond.writeUInt32LE(zip.length + 1000, end_start + 16);
        assert.equal(inspectZip(beyond).uncompressedBytes, Infinity);
        const too_many = Buffer.from(zip);
        too_many.writeUInt16LE(5, end_start + 10);
        assert.equal(inspectZip(too_many).uncompressedBytes, Infinity);
    });

    it("counts an empty archive as zero bytes", () => {
        assert.deepEqual(inspectZip(make_zip([])), { entryCount: 0, uncompressedBytes: 0 });
    });
});

describe("inspectGlb", () => {
    const minimal = JSON.stringify({ asset: { version: "2.0" } });

    it("accepts a minimal valid GLB", () => {
        assert.deepEqual(inspectGlb(make_glb(minimal)), { valid: true });
    });

    it("refuses input shorter than 20 bytes", () => {
        const result = inspectGlb(Buffer.alloc(19));
        assert.equal(result.valid, false);
        assert.match(result.reason, /too small/);
    });

    it("refuses a wrong magic", () => {
        const result = inspectGlb(make_glb(minimal, { magic: 0x12345678 }));
        assert.equal(result.valid, false);
        assert.match(result.reason, /not a GLB/);
    });

    it("refuses version 1 and names the version", () => {
        const result = inspectGlb(make_glb(minimal, { version: 1 }));
        assert.equal(result.valid, false);
        assert.match(result.reason, /version 1 is not supported/);
    });

    it("refuses a declared length that does not match the file", () => {
        const glb = make_glb(minimal);
        for (const total of [glb.length - 1, glb.length + 1]) {
            const result = inspectGlb(make_glb(minimal, { total }));
            assert.equal(result.valid, false);
            assert.match(result.reason, /truncated or damaged/);
        }
    });

    it("refuses a first chunk that is not JSON", () => {
        const result = inspectGlb(make_glb(minimal, { chunk_type: 0x004e4942 }));
        assert.equal(result.valid, false);
        assert.match(result.reason, /no valid JSON chunk/);
    });

    it("refuses a JSON chunk length running past the end of the file", () => {
        const result = inspectGlb(make_glb(minimal, { json_length: 100000 }));
        assert.equal(result.valid, false);
        assert.match(result.reason, /no valid JSON chunk/);
    });

    it("refuses an unparsable JSON chunk", () => {
        const result = inspectGlb(make_glb("{not json"));
        assert.equal(result.valid, false);
        assert.match(result.reason, /cannot be read/);
    });

    it("refuses JSON that is not an object", () => {
        for (const text of ["null", "42", "\"text\""]) {
            const result = inspectGlb(make_glb(text));
            assert.equal(result.valid, false, text);
            assert.match(result.reason, /not an object/);
        }
    });

    it("refuses buffers and images with external URIs", () => {
        for (const collection of ["buffers", "images"]) {
            const result = inspectGlb(make_glb(JSON.stringify({ [collection]: [{ uri: "https://evil.example/x.bin" }] })));
            assert.equal(result.valid, false, collection);
            assert.match(result.reason, /external file \("https:\/\/evil\.example\/x\.bin"\)/);
        }
        assert.equal(inspectGlb(make_glb(JSON.stringify({ images: [{ uri: "tex.png" }] }))).valid, false);
        assert.equal(inspectGlb(make_glb(JSON.stringify({ buffers: [{ byteLength: 1 }, { uri: "//host/a.bin" }] }))).valid, false);
    });

    it("truncates a long external URI to 80 characters in the reason", () => {
        const result = inspectGlb(make_glb(JSON.stringify({ buffers: [{ uri: `http://h/${"a".repeat(200)}` }] })));
        assert.equal(result.valid, false);
        assert.ok(result.reason.includes(`http://h/${"a".repeat(71)}"`));
        assert.ok(!result.reason.includes("a".repeat(72)));
    });

    it("accepts data: URIs and buffers without a uri", () => {
        const json = JSON.stringify({
            buffers: [{ byteLength: 4, uri: "data:application/octet-stream;base64,AAAAAA==" }, { byteLength: 4 }],
            images: [{ uri: "data:image/png;base64,iVBORw0KGgo=" }, null],
        });
        assert.deepEqual(inspectGlb(make_glb(json)), { valid: true });
    });

    it("ignores non-array buffers/images and uri on other collections", () => {
        const json = JSON.stringify({ buffers: "x", images: { uri: "http://x" }, meshes: [{ uri: "http://x" }] });
        assert.deepEqual(inspectGlb(make_glb(json)), { valid: true });
    });

    it("works on a subarray with a non-zero byte offset", () => {
        const glb = make_glb(minimal);
        const shifted = Buffer.concat([Buffer.from("zzz"), glb]).subarray(3);
        assert.deepEqual(inspectGlb(shifted), { valid: true });
    });
});
