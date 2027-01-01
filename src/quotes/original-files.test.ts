import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { saveQuoteOriginal } from "./original-files.ts";

const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const contentTypes = (type: string) => '<Types><Override PartName="/word/document.xml" ContentType="' + type + '"/></Types>';
const wordParts = [
  ["[Content_Types].xml", contentTypes("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")],
  ["_rels/.rels", "<Relationships/>"],
  ["word/document.xml", "<document/>"],
] as const;

function zip(entries: ReadonlyArray<readonly [string, string]>, compression: 0 | 8 = 0): Buffer {
  const fileParts: Buffer[] = [];
  const directoryParts: Buffer[] = [];
  let localOffset = 0;
  for (const [name, text] of entries) {
    const filename = Buffer.from(name);
    const contents = Buffer.from(text);
    const data = compression === 8 ? deflateRawSync(contents) : contents;
    const checksum = crc32(contents);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(compression, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(filename.length, 26);
    fileParts.push(local, filename, data);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(compression, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(contents.length, 24);
    entry.writeUInt16LE(filename.length, 28);
    entry.writeUInt32LE(localOffset, 42);
    directoryParts.push(entry, filename);
    localOffset += local.length + filename.length + data.length;
  }

  const directory = Buffer.concat(directoryParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...fileParts, directory, end]);
}

test("T10 original quotation uploads", async (suite) => {
  const root = await mkdtemp(join(tmpdir(), "quote-originals-"));
  suite.after(() => rm(root, { recursive: true, force: true }));
  const options = { directory: join(root, "private"), maxBytes: 1024 };
  const docx = zip(wordParts, 8);

  await suite.test("rejects empty, oversized, and unsupported files before writing", async () => {
    const cases = [
      { filename: "empty.pdf", bytes: Buffer.alloc(0), status: 400, code: "EMPTY_FILE" },
      { filename: "large.pdf", bytes: Buffer.alloc(1025), status: 413, code: "FILE_TOO_LARGE" },
      { filename: "fake.pdf", bytes: Buffer.from("plain text"), status: 415, code: "UNSUPPORTED_FILE_TYPE" },
      { filename: "truncated.pdf", bytes: Buffer.from("%PDF-1.7"), status: 415, code: "UNSUPPORTED_FILE_TYPE" },
      { filename: "wrong.txt", bytes: pdf, status: 415, code: "UNSUPPORTED_FILE_TYPE" },
      { filename: "wrong.docx", bytes: pdf, status: 415, code: "UNSUPPORTED_FILE_TYPE" },
      { filename: "generic.docx", bytes: zip([["readme.txt", "hello"]]), status: 415, code: "UNSUPPORTED_FILE_TYPE" },
      {
        filename: "renamed-macro.docx",
        bytes: zip([
          ["[Content_Types].xml", contentTypes("application/vnd.ms-word.document.macroEnabled.main+xml")],
          ...wordParts.slice(1),
        ]),
        status: 415,
        code: "UNSUPPORTED_FILE_TYPE",
      },
      { filename: "broken.docx", bytes: docx.subarray(0, -1), status: 415, code: "UNSUPPORTED_FILE_TYPE" },
    ];

    for (const { filename, bytes, status, code } of cases) {
      const result = await saveQuoteOriginal({ filename, bytes }, options);
      assert.ok(!result.ok, filename);
      assert.equal(result.status, status, filename);
      assert.equal(result.code, code, filename);
    }
    assert.deepEqual(await readdir(root), []);
  });

  await suite.test("stores PDF and DOCX bytes under generated private keys", async () => {
    const first = await saveQuoteOriginal({ filename: "../../quote.PDF", bytes: pdf }, {
      ...options, maxBytes: pdf.length,
    });
    const second = await saveQuoteOriginal({ filename: "C:\\fakepath\\Supplier.docx", bytes: docx }, options);
    assert.ok(first.ok);
    assert.ok(second.ok);
    assert.match(first.fileKey, /^[a-f0-9-]{36}\.pdf$/);
    assert.match(second.fileKey, /^[a-f0-9-]{36}\.docx$/);

    for (const [result, bytes] of [[first, pdf], [second, docx]] as const) {
      assert.deepEqual(await readFile(join(options.directory, result.fileKey)), bytes);
      assert.equal(result.contentHash, createHash("sha256").update(bytes).digest("hex"));
    }
    assert.deepEqual((await readdir(options.directory)).sort(), [first.fileKey, second.fileKey].sort());
  });

  await suite.test("gives repeated filenames different keys", async () => {
    const first = await saveQuoteOriginal({ filename: "quote.pdf", bytes: pdf }, options);
    const second = await saveQuoteOriginal({ filename: "quote.pdf", bytes: pdf }, options);
    assert.ok(first.ok);
    assert.ok(second.ok);
    assert.notEqual(first.fileKey, second.fileKey);
    assert.equal(first.contentHash, second.contentHash);
  });
});
