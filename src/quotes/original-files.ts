import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

type QuoteUpload = {
  filename: string;
  bytes: Buffer;
};

type StorageOptions = {
  directory: string;
  maxBytes: number;
};

export type UploadFailure = {
  ok: false;
  status: 400 | 413 | 415;
  code: "EMPTY_FILE" | "FILE_TOO_LARGE" | "UNSUPPORTED_FILE_TYPE";
  message: string;
};

type SavedOriginal = {
  ok: true;
  fileKey: string;
  contentHash: string;
};

type OpenOriginal = {
  file: FileHandle;
  size: bigint;
};

export type ValidatedQuoteOriginal = {
  ok: true;
  bytes: Buffer;
  extension: ".pdf" | ".docx";
  contentHash: string;
};

const zipLocalHeader = 0x04034b50;
const zipDirectoryEntry = 0x02014b50;
const zipDirectoryEnd = 0x06054b50;
const zipDirectoryEndLength = 22;
const zipDirectoryEntryLength = 46;
const wordContentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

function findZipDirectoryEnd(bytes: Buffer): number {
  const earliest = Math.max(0, bytes.length - zipDirectoryEndLength - 0xffff);
  for (let offset = bytes.length - zipDirectoryEndLength; offset >= earliest; offset--) {
    if (
      bytes.readUInt32LE(offset) === zipDirectoryEnd &&
      offset + zipDirectoryEndLength + bytes.readUInt16LE(offset + 20) === bytes.length
    ) {
      return offset;
    }
  }
  return -1;
}

function isDocx(bytes: Buffer, maxBytes: number): boolean {
  const directoryEnd = findZipDirectoryEnd(bytes);
  if (directoryEnd < 4 || bytes.readUInt32LE(0) !== zipLocalHeader) {
    return false;
  }

  const entryCount = bytes.readUInt16LE(directoryEnd + 10);
  const directorySize = bytes.readUInt32LE(directoryEnd + 12);
  const directoryStart = bytes.readUInt32LE(directoryEnd + 16);
  // Ordinary DOCX files are single-disk ZIP packages.
  if (
    bytes.readUInt32LE(directoryEnd + 4) !== 0 ||
    bytes.readUInt16LE(directoryEnd + 8) !== entryCount ||
    directoryStart + directorySize !== directoryEnd
  ) {
    return false;
  }

  const requiredParts = new Set(["[Content_Types].xml", "_rels/.rels", "word/document.xml"]);
  let entryOffset = directoryStart;
  for (let index = 0; index < entryCount; index++) {
    const nameStart = entryOffset + zipDirectoryEntryLength;
    if (nameStart > directoryEnd || bytes.readUInt32LE(entryOffset) !== zipDirectoryEntry) {
      return false;
    }

    const nameEnd = nameStart + bytes.readUInt16LE(entryOffset + 28);
    const nextEntry = nameEnd + bytes.readUInt16LE(entryOffset + 30) + bytes.readUInt16LE(entryOffset + 32);
    const localHeaderOffset = bytes.readUInt32LE(entryOffset + 42);
    if (
      nextEntry > directoryEnd ||
      localHeaderOffset + 30 > directoryStart ||
      bytes.readUInt32LE(localHeaderOffset) !== zipLocalHeader ||
      (bytes.readUInt16LE(entryOffset + 8) & 1) !== 0
    ) {
      return false;
    }

    const name = bytes.toString("utf8", nameStart, nameEnd);
    const localNameStart = localHeaderOffset + 30;
    const localNameEnd = localNameStart + bytes.readUInt16LE(localHeaderOffset + 26);
    const dataStart = localNameEnd + bytes.readUInt16LE(localHeaderOffset + 28);
    const dataEnd = dataStart + bytes.readUInt32LE(entryOffset + 20);
    const compression = bytes.readUInt16LE(entryOffset + 10);
    if (
      dataEnd > directoryStart ||
      !bytes.subarray(localNameStart, localNameEnd).equals(bytes.subarray(nameStart, nameEnd)) ||
      bytes.readUInt16LE(localHeaderOffset + 8) !== compression
    ) {
      return false;
    }

    if (name === "[Content_Types].xml") {
      if (!requiredParts.has(name) || !isWordContentTypes(bytes.subarray(dataStart, dataEnd), compression, maxBytes)) {
        return false;
      }
    }
    requiredParts.delete(name);
    entryOffset = nextEntry;
  }

  return entryOffset === directoryEnd && requiredParts.size === 0;
}

function isWordContentTypes(contents: Buffer, compression: number, maxBytes: number): boolean {
  if (compression !== 0 && compression !== 8) {
    return false;
  }

  try {
    const xml = compression === 8 ? inflateRawSync(contents, { maxOutputLength: maxBytes }) : contents;
    const encoding = xml[0] === 0xff && xml[1] === 0xfe ? "utf16le" : "utf8";
    return xml.toString(encoding).includes(wordContentType);
  } catch {
    return false;
  }
}

function isPdf(bytes: Buffer): boolean {
  return /^%PDF-(?:1\.[0-7]|2\.0)$/.test(bytes.toString("latin1", 0, 8)) &&
    bytes.subarray(-1024).includes("%%EOF");
}

export function validateQuoteOriginal(upload: QuoteUpload, maxBytes: number): ValidatedQuoteOriginal | UploadFailure {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("The quotation upload limit must be a positive number of bytes.");
  }
  if (upload.bytes.length === 0) {
    return { ok: false, status: 400, code: "EMPTY_FILE", message: "The uploaded file is empty." };
  }
  if (upload.bytes.length > maxBytes) {
    return { ok: false, status: 413, code: "FILE_TOO_LARGE", message: "The uploaded file exceeds the size limit." };
  }

  const extension = extname(upload.filename).toLowerCase();
  const bytes = Buffer.from(upload.bytes);
  if ((extension !== ".pdf" && extension !== ".docx") ||
      (extension === ".pdf" ? !isPdf(bytes) : !isDocx(bytes, maxBytes))) {
    return { ok: false, status: 415, code: "UNSUPPORTED_FILE_TYPE", message: "Upload a valid PDF or DOCX file." };
  }

  const contentHash = createHash("sha256").update(bytes).digest("hex");
  return { ok: true, bytes, extension, contentHash };
}

export async function storeQuoteOriginal(original: ValidatedQuoteOriginal, storageDirectory: string): Promise<SavedOriginal> {
  if (!storageDirectory.trim()) {
    throw new Error("Set a private directory for original quotations.");
  }
  const directory = resolve(storageDirectory);
  const fileKey = randomUUID() + original.extension;
  const destination = join(directory, fileKey);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await open(destination, "wx", 0o600);
  try {
    try {
      await file.writeFile(original.bytes);
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(destination, { force: true }).catch(() => undefined);
    throw error;
  }

  return { ok: true, fileKey, contentHash: original.contentHash };
}

export async function saveQuoteOriginal(upload: QuoteUpload, options: StorageOptions): Promise<SavedOriginal | UploadFailure> {
  const original = validateQuoteOriginal(upload, options.maxBytes);
  return original.ok ? storeQuoteOriginal(original, options.directory) : original;
}

export async function removeQuoteOriginal(directory: string, fileKey: string): Promise<void> {
  const path = quoteOriginalPath(directory, fileKey);
  if (!path) {
    throw new Error("Invalid quotation storage key.");
  }

  await rm(path, { force: true });
}

export function getQuoteOriginalsDirectory(): string {
  return process.env.QUOTE_ORIGINALS_DIRECTORY?.trim() || join(homedir(), ".supplier-quotation", "originals");
}

export function getQuoteMaxUploadBytes(): number {
  return Number(process.env.QUOTE_MAX_UPLOAD_BYTES ?? 10 * 1024 * 1024);
}

function quoteOriginalPath(directory: string, fileKey: string): string | null {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:pdf|docx)$/.test(fileKey)) {
    return null;
  }
  return join(resolve(directory), fileKey);
}

export async function openQuoteOriginal(directory: string, fileKey: string): Promise<OpenOriginal | null> {
  const path = quoteOriginalPath(directory, fileKey);
  if (!path) {
    return null;
  }

  try {
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile()) {
      return null;
    }

    const file = await open(path, "r");
    try {
      // Check the opened handle against the regular file we inspected before opening it.
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
        await file.close();
        return null;
      }
      return { file, size: opened.size };
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}
