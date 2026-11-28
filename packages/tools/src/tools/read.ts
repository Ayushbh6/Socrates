import { readFile } from "node:fs/promises";
import path from "node:path";
import { ReadInput } from "@socrates/contracts";
import { countTokens } from "@socrates/shared";
import { RESULT_CEILING_TOKENS, cutLine } from "../bounds";
import { ToolError } from "../errors";
import { hashBytes, notFound, readTextFile, splitLines, statOrNull } from "../files";
import type { ToolHandler, ToolOutput } from "../handler";
import { IMAGE_EXTENSIONS, IMAGE_MAX_BYTES, IMAGE_MAX_SIDE, describeImage, imageInfo } from "../images";
import type { ResolvedPath } from "../workspace";

export const READ_DEFAULT_LIMIT = 2000;
export const READ_MAX_LINE_CHARS = 2000;
/** Room left under the ceiling for the header and paging footer. */
const FRAME_TOKENS = 200;

export const readTool: ToolHandler<ReadInput> = {
  name: "read",
  description: [
    "Read lines of one UTF-8 text file, or of a file under an active Skill's resource_base (read-only). Each line starts with its number (\"42: text\"), which is not part of the file.",
    `A window stops at limit (default ${READ_DEFAULT_LIMIT} lines) or about ${RESULT_CEILING_TOKENS} tokens; the footer gives the next offset. Lines over ${READ_MAX_LINE_CHARS} characters are cut. Binary files are refused; list a directory with glob.`,
    "A PNG, JPEG, GIF or WebP image is shown to you when you can see images; otherwise you are told so, and must not guess its content.",
  ].join(" "),
  schema: ReadInput,
  concurrency: "parallel",
  mutating: false,
  async execute(input, ctx) {
    const file = ctx.resolveReadPath ? await ctx.resolveReadPath(input.path) : await ctx.path(input.path);
    if (IMAGE_EXTENSIONS.has(path.extname(file.abs).toLowerCase())) return readImage(file, ctx.vision);
    const text = await readTextFile(file);
    const all = splitLines(text.text);
    const offset = input.offset ?? 1;
    const limit = input.limit ?? READ_DEFAULT_LIMIT;
    if (all.length === 0 && offset === 1) {
      const result = { path: file.rel, offset: 1, lines: [], total_lines: 0, truncated: false, next_offset: null };
      return { content: `${file.rel} is empty (0 lines).`, result, observed: [{ path: file.rel, hash: text.hash }] };
    }
    if (offset > all.length) {
      throw new ToolError("offset_out_of_range", `offset ${offset} is past the end of ${file.rel}, which has ${all.length} lines.`, `Use an offset between 1 and ${all.length}.`);
    }

    const lines: { number: number; text: string }[] = [];
    let tokens = 0;
    let cutLines = false;
    for (let i = offset - 1; i < all.length && lines.length < limit; i++) {
      const raw = all[i]!;
      const shown = cutLine(raw, READ_MAX_LINE_CHARS);
      if (shown !== raw) cutLines = true;
      const rendered = `${i + 1}: ${shown}`;
      const cost = countTokens(rendered) + 1;
      if (lines.length > 0 && tokens + cost > RESULT_CEILING_TOKENS - FRAME_TOKENS) break;
      tokens += cost;
      lines.push({ number: i + 1, text: shown });
    }
    const last = lines[lines.length - 1]!.number;
    const nextOffset = last < all.length ? last + 1 : null;
    const truncated = nextOffset !== null || cutLines;
    const result = { path: file.rel, offset, lines, total_lines: all.length, truncated, next_offset: nextOffset };

    const header = `${file.rel} — lines ${offset}–${last} of ${all.length}`;
    const footer = nextOffset !== null ? `\n[More lines remain: continue with read offset ${nextOffset}.]` : "";
    const content = `${header}\n${lines.map((l) => `${l.number}: ${l.text}`).join("\n")}${footer}`;
    return { content, result, observed: [{ path: file.rel, hash: text.hash }] };
  },
};

/**
 * An image file (agent-harness.md, "Images"): shown to a model that can see
 * it, with one line naming it; described, never shown, to one that cannot.
 * The image is not stored: the file it came from is, with its hash.
 */
async function readImage(file: ResolvedPath, vision: boolean): Promise<ToolOutput> {
  const stat = await statOrNull(file.abs);
  if (!stat) throw await notFound(file);
  if (!stat.isFile()) throw new ToolError("not_a_file", `${file.rel} is not a regular file.`, "Read a regular file.", false);
  if (stat.size > IMAGE_MAX_BYTES) {
    throw new ToolError("image_too_large", `${file.rel} is ${stat.size} bytes, above the ${IMAGE_MAX_BYTES}-byte image limit.`, `Make a smaller copy first, for example with terminal: sips -Z 1600 "${file.rel}" --out /tmp/smaller.png, then read that.`, false);
  }
  const bytes = await readFile(file.abs);
  const info = imageInfo(bytes);
  if (!info) throw new ToolError("not_an_image", `${file.rel} is not a PNG, JPEG, GIF or WebP image.`, "Check the file type with terminal: file, or read it as text if it is one.", false);
  if (vision && Math.max(info.width, info.height) > IMAGE_MAX_SIDE) {
    throw new ToolError("image_too_large", `${file.rel} is ${info.width}×${info.height} pixels, above the ${IMAGE_MAX_SIDE}-pixel limit on a side.`, `Make a smaller copy first, for example with terminal: sips -Z 2000 "${file.rel}" --out /tmp/smaller.png, then read that.`, false);
  }
  const observed = [{ path: file.rel, hash: hashBytes(bytes) }];
  const description = describeImage(info, stat.size);
  const result = { path: file.rel, image: { media_type: info.mediaType, width: info.width, height: info.height, bytes: stat.size }, shown: vision };
  if (!vision) {
    return { content: `${file.rel} is an image (${description}). The current model cannot see images, so its content is unknown: say so rather than guess.`, result, observed };
  }
  return { content: `${file.rel} — image, ${description}, shown below.`, result, observed, images: [{ mediaType: info.mediaType, data: bytes.toString("base64") }] };
}
