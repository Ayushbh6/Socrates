import { readFile } from "node:fs/promises";
import sharp from "sharp";
import type { Attachment, DecisionImage, ImageData } from "@socrates/contracts";
import type { LedgerStore, Turn } from "@socrates/store";
import { IMAGE_MAX_SIDE } from "@socrates/tools";

/** The images attached to the message a turn answers (agent-harness.md, "Images"). */
export function requestAttachments(store: LedgerStore, turn: Turn): Attachment[] {
  return store.requestForTurn(turn.id).attachments;
}

/**
 * What a model is shown as the user's words: the exact text, or for a message
 * that is only images, a note saying so. The stored text is never changed.
 */
export function requestText(text: string, attachments: Attachment[]): string {
  return text.trim() || !attachments.length ? text : "(The user sent no text, only the images below.)";
}

/**
 * The lines naming a message's attachments, kept with the message wherever it
 * is shown to a model, so a later turn knows each image's path and reads it
 * again to look. `vision` says whether the current model is shown them now
 * (null in history, where they are never shown).
 */
export function attachmentLines(attachments: Attachment[], vision: boolean | null = null): string {
  if (!attachments.length) return "";
  const lines = attachments.map((a, i) => `${i + 1}. ${a.path} — ${JSON.stringify(a.name)}, ${a.width}×${a.height} ${a.media_type.slice("image/".length).toUpperCase()}`);
  const note = vision === true ? "They are shown with this message; read one by its path to look again later."
    : vision === false ? "The current model cannot see images: only their names and sizes are known. Say so rather than guess what they show."
    : "Read one by its path to look at it again.";
  return `[The user attached ${attachments.length === 1 ? "an image" : `${attachments.length} images`}. ${note}]\n${lines.join("\n")}`;
}

/** Attached images together stay under this many bytes, well inside every provider's request limit (Anthropic's is 32 MB). */
const ATTACHED_TOTAL_BYTES = 15 * 1024 * 1024;
/** A single attached image above this many bytes is made smaller before it is sent. */
const ATTACHED_IMAGE_BYTES = 3.5 * 1024 * 1024;
/** An image made smaller fits within this many pixels on its longer side. */
const SHRUNK_SIDE = 2000;

/**
 * The attached images themselves, for a model that can see; one that has gone
 * missing is left out. An image a provider would refuse (over 8,000 pixels on a
 * side) or that would make the request too large is sent as a smaller copy;
 * the stored original is never changed.
 */
export async function attachmentImages(attachments: Attachment[], log?: (message: string) => void): Promise<ImageData[]> {
  const images: ImageData[] = [];
  const perImage = Math.min(ATTACHED_IMAGE_BYTES, ATTACHED_TOTAL_BYTES / Math.max(1, attachments.length));
  for (const a of attachments) {
    try {
      const bytes = await readFile(a.path);
      const tooTall = Math.max(a.width ?? 0, a.height ?? 0) > IMAGE_MAX_SIDE;
      images.push(tooTall || bytes.length > perImage ? await shrunk(bytes, a.media_type) : { mediaType: a.media_type, data: bytes.toString("base64") });
    } catch (error) {
      log?.(`attachment ${a.id} is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return images;
}

/** A smaller copy: fitted within SHRUNK_SIDE pixels, a photo as JPEG, anything else as PNG. */
async function shrunk(bytes: Buffer, mediaType: Attachment["media_type"]): Promise<ImageData> {
  const image = sharp(bytes, { limitInputPixels: 200_000_000 }).rotate().resize(SHRUNK_SIDE, SHRUNK_SIDE, { fit: "inside", withoutEnlargement: true });
  const jpeg = mediaType === "image/jpeg";
  const data = await (jpeg ? image.jpeg({ quality: 85 }) : image.png()).toBuffer();
  return { mediaType: jpeg ? "image/jpeg" : "image/png", data: data.toString("base64") };
}

/** Decision images are pixels, never filenames. Originals remain untouched for retrieval.
 * Normalize orientation and fit within 1536px, without cropping. Animated inputs
 * deliberately fall back: a single frame is not evidence of the whole attachment.
 */
export async function decisionImages(attachments: Attachment[], signal?: AbortSignal): Promise<{ images: DecisionImage[]; unavailable?: string }> {
  const images: DecisionImage[] = [];
  for (const attachment of attachments) {
    signal?.throwIfAborted();
    try {
      const bytes = await readFile(attachment.path);
      const source = sharp(bytes, { limitInputPixels: 40_000_000 });
      const meta = await source.metadata();
      if ((meta.pages ?? 1) > 1) return { images: [], unavailable: "Animated attachment requires main-agent assessment; decider does not support animation" };
      const { data, info } = await source.rotate().resize(1536, 1536, { fit: "inside", withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
      images.push({ mediaType: "image/png", data: data.toString("base64"), width: info.width, height: info.height });
    } catch {
      signal?.throwIfAborted();
      return { images: [], unavailable: `Attachment ${attachment.id} could not be prepared; no partial image decision was made` };
    }
  }
  signal?.throwIfAborted();
  return { images };
}
