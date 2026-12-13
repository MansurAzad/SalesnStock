/**
 * Minimal ZIP writer/reader for the v2 backup format — no new
 * dependency (the app only had xlsx.ts's stored-method writer).
 *
 * Writer: streaming. Entries may be async iterables, so a backup
 * with large call recordings never has to fit in memory on export.
 * Local headers use data descriptors (flag bit 3) because CRC and
 * sizes are only known after the entry has streamed; the central
 * directory at the end carries the final values. NDJSON/manifest
 * entries are deflated (node:zlib), storage objects are stored
 * (already-compressed media gains nothing from deflate).
 *
 * Reader: central-directory based, with hostile-archive guards —
 * zip-slip names, duplicates, unsupported methods, zip64, per-entry
 * and total uncompressed caps, compression-ratio cap, CRC check on
 * every extracted entry. Restore validates the whole archive before
 * anything is staged.
 *
 * Limits (stated in the UI): archives and single entries must stay
 * under 4GB (no zip64); restore additionally caps total uncompressed
 * size (see RESTORE caps in admin-backup.server.ts).
 */
import { createDeflateRaw, inflateRawSync } from "node:zlib";
import { crc32 } from "@/lib/xlsx";

export { crc32 };

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const DESCRIPTOR_SIG = 0x08074b50;
const MAX_U32 = 0xffffffff;

function u16(v: number): Uint8Array {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
}
function u32(v: number): Uint8Array {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Incremental CRC-32 (same polynomial as xlsx.ts crc32). */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export class Crc32 {
  private crc = 0xffffffff;
  update(bytes: Uint8Array): void {
    let crc = this.crc;
    for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
    this.crc = crc;
  }
  value(): number {
    return (this.crc ^ 0xffffffff) >>> 0;
  }
}

export type ZipWriteEntry = {
  name: string;
  /** 0 = stored, 8 = deflate. */
  method: 0 | 8;
  data: AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Uint8Array;
};

async function* entryChunks(data: ZipWriteEntry["data"]): AsyncGenerator<Uint8Array> {
  // ArrayBuffer.isView, not instanceof: TextEncoder/Blob bytes can
  // come from a different realm (jsdom tests, edge runtimes).
  if (ArrayBuffer.isView(data)) {
    yield data as Uint8Array;
    return;
  }
  if (Symbol.asyncIterator in Object(data)) {
    yield* data as AsyncIterable<Uint8Array>;
    return;
  }
  yield* data as Iterable<Uint8Array>;
}

async function* deflateChunks(
  source: AsyncIterable<Uint8Array>,
  onPlain: (chunk: Uint8Array) => void,
): AsyncGenerator<Uint8Array> {
  const deflater = createDeflateRaw({ level: 6 });
  const queue: Uint8Array[] = [];
  let failure: Error | null = null;
  let ended = false;
  deflater.on("data", (chunk: Buffer) => queue.push(new Uint8Array(chunk)));
  deflater.on("error", (e: Error) => {
    failure = e;
  });
  deflater.on("end", () => {
    ended = true;
  });
  const pump = (async () => {
    for await (const chunk of source) {
      onPlain(chunk);
      if (!deflater.write(chunk)) {
        await new Promise<void>((resolve) => deflater.once("drain", resolve));
      }
    }
    deflater.end();
  })();
  pump.catch((e: Error) => {
    failure = e;
    deflater.destroy();
  });
  for (;;) {
    while (queue.length > 0) yield queue.shift()!;
    if (failure) throw failure;
    if (ended) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await pump;
}

/**
 * Stream a zip archive. `onEntryDone` fires per entry with final
 * sizes (progress + manifest bookkeeping on the caller side).
 */
export async function* zipStream(
  entries: AsyncIterable<ZipWriteEntry> | Iterable<ZipWriteEntry>,
  opts?: {
    onEntryDone?: (info: { name: string; bytes: number; compressedBytes: number }) => void;
  },
): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  const central: Uint8Array[] = [];
  let offset = 0;
  let count = 0;

  for await (const entry of entries as AsyncIterable<ZipWriteEntry>) {
    assertSafeEntryName(entry.name);
    if (offset > MAX_U32) throw new Error("Backup archive exceeds the 4GB zip limit");
    const nameBytes = encoder.encode(entry.name);
    const localOffset = offset;
    const header = concat([
      u32(LOCAL_SIG),
      u16(20), // version needed
      u16(0x0808), // flags: UTF-8 names + data descriptor
      u16(entry.method),
      u16(0), // mod time
      u16(0x21), // mod date (1980-01-01)
      u32(0), // crc (in descriptor)
      u32(0), // compressed size (in descriptor)
      u32(0), // uncompressed size (in descriptor)
      u16(nameBytes.length),
      u16(0), // extra length
      nameBytes,
    ]);
    yield header;
    offset += header.length;

    const crc = new Crc32();
    let plainBytes = 0;
    let compressedBytes = 0;
    const plain = entryChunks(entry.data);
    const outChunks =
      entry.method === 8
        ? deflateChunks(plain, (chunk) => {
            crc.update(chunk);
            plainBytes += chunk.length;
          })
        : (async function* () {
            for await (const chunk of plain) {
              crc.update(chunk);
              plainBytes += chunk.length;
              yield chunk;
            }
          })();
    for await (const chunk of outChunks) {
      compressedBytes += chunk.length;
      offset += chunk.length;
      if (plainBytes > MAX_U32 || compressedBytes > MAX_U32 || offset > MAX_U32) {
        throw new Error(`Backup entry ${entry.name} exceeds the 4GB zip limit`);
      }
      yield chunk;
    }

    const descriptor = concat([
      u32(DESCRIPTOR_SIG),
      u32(crc.value()),
      u32(compressedBytes),
      u32(plainBytes),
    ]);
    yield descriptor;
    offset += descriptor.length;

    central.push(
      concat([
        u32(CENTRAL_SIG),
        u16(20), // version made by
        u16(20), // version needed
        u16(0x0808),
        u16(entry.method),
        u16(0),
        u16(0x21),
        u32(crc.value()),
        u32(compressedBytes),
        u32(plainBytes),
        u16(nameBytes.length),
        u16(0), // extra
        u16(0), // comment
        u16(0), // disk number
        u16(0), // internal attrs
        u32(0), // external attrs
        u32(localOffset),
        nameBytes,
      ]),
    );
    count += 1;
    opts?.onEntryDone?.({ name: entry.name, bytes: plainBytes, compressedBytes });
  }

  const centralBytes = concat(central);
  yield centralBytes;
  yield concat([
    u32(EOCD_SIG),
    u16(0),
    u16(0),
    u16(count),
    u16(count),
    u32(centralBytes.length),
    u32(offset),
    u16(0),
  ]);
}

/** Collect a streamed zip into one buffer (auto-backup / tests). */
export async function zipToBuffer(
  entries: AsyncIterable<ZipWriteEntry> | Iterable<ZipWriteEntry>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of zipStream(entries)) chunks.push(chunk);
  return concat(chunks);
}

/* ------------------------------------------------------------ reader */

export type ZipEntryInfo = {
  name: string;
  method: number;
  crc: number;
  compressedBytes: number;
  bytes: number;
  localOffset: number;
};

export type ZipReadCaps = {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  /** Max uncompressed/compressed ratio per entry (zip-bomb guard). */
  maxRatio: number;
};

export const DEFAULT_ZIP_CAPS: ZipReadCaps = {
  maxEntries: 200_000,
  maxEntryBytes: 2 * 1024 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxRatio: 200,
};

/** Zip-slip / hostile name guard, shared by writer and reader. */
export function assertSafeEntryName(name: string): void {
  if (
    !name ||
    name.startsWith("/") ||
    name.startsWith("\\") ||
    /^[a-zA-Z]:/.test(name) ||
    name.includes("\\") ||
    name.split("/").some((seg) => seg === ".." || seg === "." || seg === "")
  ) {
    throw new Error(`Unsafe zip entry name: ${JSON.stringify(name)}`);
  }
}

function readU16(buf: Uint8Array, at: number): number {
  return buf[at]! | (buf[at + 1]! << 8);
}
function readU32(buf: Uint8Array, at: number): number {
  return (buf[at]! | (buf[at + 1]! << 8) | (buf[at + 2]! << 16) | (buf[at + 3]! << 24)) >>> 0;
}

/** Parse + validate the central directory. Throws on anything hostile. */
export function readZipIndex(
  buf: Uint8Array,
  caps: ZipReadCaps = DEFAULT_ZIP_CAPS,
): ZipEntryInfo[] {
  if (buf.length < 22) throw new Error("File is too small to be a zip backup");
  // Find EOCD (scan the last 64KB + 22 for a comment).
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - (22 + 65535));
  for (let i = buf.length - 22; i >= scanFrom; i -= 1) {
    if (readU32(buf, i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip file (end-of-directory not found)");
  const count = readU16(buf, eocd + 10);
  const centralSize = readU32(buf, eocd + 12);
  const centralOffset = readU32(buf, eocd + 16);
  if (count === 0xffff || centralSize === MAX_U32 || centralOffset === MAX_U32) {
    throw new Error("Zip64 backups are not supported (4GB limit)");
  }
  if (count > caps.maxEntries) throw new Error(`Zip has too many entries (${count})`);
  if (centralOffset + centralSize > buf.length)
    throw new Error("Zip central directory is truncated");

  const decoder = new TextDecoder();
  const entries: ZipEntryInfo[] = [];
  const seen = new Set<string>();
  let total = 0;
  let at = centralOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buf.length || readU32(buf, at) !== CENTRAL_SIG) {
      throw new Error("Zip central directory is corrupt");
    }
    const method = readU16(buf, at + 10);
    const crc = readU32(buf, at + 16);
    const compressedBytes = readU32(buf, at + 20);
    const bytes = readU32(buf, at + 24);
    const nameLen = readU16(buf, at + 28);
    const extraLen = readU16(buf, at + 30);
    const commentLen = readU16(buf, at + 32);
    const localOffset = readU32(buf, at + 42);
    if (compressedBytes === MAX_U32 || bytes === MAX_U32 || localOffset === MAX_U32) {
      throw new Error("Zip64 backups are not supported (4GB limit)");
    }
    const name = decoder.decode(buf.subarray(at + 46, at + 46 + nameLen));
    assertSafeEntryName(name);
    if (seen.has(name)) throw new Error(`Zip contains ${name} twice`);
    seen.add(name);
    if (method !== 0 && method !== 8) {
      throw new Error(`Zip entry ${name} uses unsupported compression method ${method}`);
    }
    if (bytes > caps.maxEntryBytes)
      throw new Error(`Zip entry ${name} is too large (${bytes} bytes)`);
    total += bytes;
    if (total > caps.maxTotalBytes)
      throw new Error("Zip uncompressed size exceeds the restore limit");
    if (compressedBytes > 0 && bytes / compressedBytes > caps.maxRatio) {
      throw new Error(`Zip entry ${name} has a suspicious compression ratio (possible zip bomb)`);
    }
    entries.push({ name, method, crc, compressedBytes, bytes, localOffset });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Extract one entry, verifying size + CRC. */
export function extractZipEntry(buf: Uint8Array, entry: ZipEntryInfo): Uint8Array {
  const at = entry.localOffset;
  if (at + 30 > buf.length || readU32(buf, at) !== LOCAL_SIG) {
    throw new Error(`Zip entry ${entry.name} local header is corrupt`);
  }
  const nameLen = readU16(buf, at + 26);
  const extraLen = readU16(buf, at + 28);
  const dataStart = at + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedBytes;
  if (dataEnd > buf.length) throw new Error(`Zip entry ${entry.name} is truncated`);
  const compressed = buf.subarray(dataStart, dataEnd);
  let plain: Uint8Array;
  if (entry.method === 0) {
    plain = new Uint8Array(compressed);
  } else {
    try {
      plain = new Uint8Array(
        inflateRawSync(compressed, { maxOutputLength: Math.max(entry.bytes, 1) }),
      );
    } catch {
      throw new Error(`Zip entry ${entry.name} cannot be decompressed (damaged file)`);
    }
  }
  if (plain.length !== entry.bytes) {
    throw new Error(`Zip entry ${entry.name} size mismatch (damaged file)`);
  }
  if (crc32(plain) !== entry.crc) {
    throw new Error(`Zip entry ${entry.name} CRC mismatch (damaged file)`);
  }
  return plain;
}
