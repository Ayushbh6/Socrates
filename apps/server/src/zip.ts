import { crc32, inflateRawSync } from "node:zlib";

/**
 * A small, strict zip reader for uploaded Skills (architecture/server.md,
 * "Skills and MCP servers"). It reads the central directory, then each
 * entry's data, and refuses anything it cannot vouch for: encryption,
 * ZIP64, multi-disk archives, methods other than stored and deflate,
 * symbolic links and other special files, absolute paths, `..`, duplicate
 * names, and more files or bytes than the limits allow. Sizes are checked
 * against what inflating actually produces, never only against the header.
 */

export interface ZipLimits {
  /** Regular files, directories not counted. */
  maxFiles: number;
  /** Total uncompressed bytes of every file. */
  maxBytes: number;
}

export interface ZipFile {
  /** Forward-slash relative path, validated: no empty, `.` or `..` segment. */
  path: string;
  data: Buffer;
}

export class ZipError extends Error {
  override name = "ZipError";
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const UNIX = 3;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const PATH_MAX_CHARS = 512;

/** A relative path inside the archive, or why it cannot be one. */
export function safeEntryPath(raw: string): { path: string; dir: boolean } {
  if (raw.includes("\0")) throw new ZipError("The zip has a file name with a NUL character.");
  const name = raw.replace(/\\/g, "/");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new ZipError(`The zip holds an absolute path (${raw}); a Skill's files must be relative.`);
  const dir = name.endsWith("/");
  const segments = name.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === "..")) throw new ZipError(`The zip holds a path that climbs out of its folder (${raw}).`);
  if (!segments.length) {
    if (dir) return { path: "", dir };
    throw new ZipError(`The zip holds an entry without a name (${raw}).`);
  }
  const path = segments.join("/");
  if (path.length > PATH_MAX_CHARS) throw new ZipError(`The zip holds a path longer than ${PATH_MAX_CHARS} characters.`);
  return { path, dir };
}

function findEnd(buf: Buffer): number {
  const last = buf.length - 22;
  const first = Math.max(0, last - 0xffff);
  for (let at = last; at >= first; at--) if (buf.readUInt32LE(at) === EOCD) return at;
  throw new ZipError("This is not a zip file, or it is damaged.");
}

/** Every regular file in the archive, in central-directory order. */
export function readZip(buf: Buffer, limits: ZipLimits): ZipFile[] {
  if (buf.length < 22) throw new ZipError("This is not a zip file, or it is damaged.");
  const end = findEnd(buf);
  const disk = buf.readUInt16LE(end + 4), cdDisk = buf.readUInt16LE(end + 6);
  const count = buf.readUInt16LE(end + 10), size = buf.readUInt32LE(end + 12), offset = buf.readUInt32LE(end + 16);
  if (disk !== 0 || cdDisk !== 0) throw new ZipError("Split (multi-part) zip files are not supported.");
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new ZipError("ZIP64 archives are not supported; a Skill is far smaller than that.");
  if (offset + size > end) throw new ZipError("The zip's directory is damaged.");
  // Directories are entries too, so allow some beside the file limit before reading any.
  if (count > limits.maxFiles * 2 + 64) throw new ZipError(`The zip holds more than ${limits.maxFiles} files.`);

  const files: ZipFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  let at = offset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== CENTRAL) throw new ZipError("The zip's directory is damaged.");
    const madeBy = buf.readUInt16LE(at + 4);
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const csize = buf.readUInt32LE(at + 20);
    const usize = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28), extraLength = buf.readUInt16LE(at + 30), commentLength = buf.readUInt16LE(at + 32);
    const external = buf.readUInt32LE(at + 38);
    const local = buf.readUInt32LE(at + 42);
    const raw = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) throw new ZipError(`The zip is encrypted (${raw}); upload it without a password.`);
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) throw new ZipError("ZIP64 archives are not supported; a Skill is far smaller than that.");
    const entry = safeEntryPath(raw);
    const mode = madeBy >> 8 === UNIX ? (external >>> 16) & S_IFMT : 0;
    if (mode === S_IFLNK) throw new ZipError(`The zip holds a symbolic link (${raw}); Skills can hold only plain files.`);
    if (mode !== 0 && mode !== S_IFREG && mode !== S_IFDIR) throw new ZipError(`The zip holds a special file (${raw}); Skills can hold only plain files.`);
    if (entry.dir || mode === S_IFDIR) {
      if (usize !== 0) throw new ZipError(`The zip's directory entry ${raw} holds data.`);
      continue;
    }
    if (seen.has(entry.path)) throw new ZipError(`The zip holds ${entry.path} twice.`);
    seen.add(entry.path);
    if (files.length >= limits.maxFiles) throw new ZipError(`The zip holds more than ${limits.maxFiles} files.`);
    total += usize;
    if (total > limits.maxBytes) throw new ZipError(`The zip unpacks to more than ${Math.round(limits.maxBytes / 1024 / 1024)} MB.`);

    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) throw new ZipError(`The zip's entry ${raw} is damaged.`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + csize > buf.length) throw new ZipError(`The zip's entry ${raw} is cut short.`);
    const stored = buf.subarray(start, start + csize);
    let data: Buffer;
    if (method === 0) {
      if (csize !== usize) throw new ZipError(`The zip's entry ${raw} is damaged.`);
      data = Buffer.from(stored);
    } else if (method === 8) {
      try {
        // The declared size bounds what inflating may produce, so a zip bomb stops at it.
        data = inflateRawSync(stored, { maxOutputLength: Math.max(1, usize) });
      } catch {
        throw new ZipError(`The zip's entry ${raw} is damaged or larger than it claims.`);
      }
    } else {
      throw new ZipError(`The zip's entry ${raw} uses a compression method Socrates cannot read; zip it again with standard (deflate) compression.`);
    }
    if (data.length !== usize || crc32(data) !== crc) throw new ZipError(`The zip's entry ${raw} is damaged (its size or checksum does not match).`);
    files.push({ path: entry.path, data });
  }
  return files;
}
