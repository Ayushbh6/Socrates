import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { attachmentImages } from "../src/attachments";
import { continueTask } from "../../router/test/helpers";
import { call, contextText, final, tempDir, world } from "./helpers";

const png = readFileSync(path.join(import.meta.dirname, "../../tools/test/fixture-label.png"));

describe("images in a turn", () => {
  it("shows an image read in this turn to a model that can see, and only text about it later", async () => {
    const w = await world({ files: { "label.png": png } });
    const { socrates, model } = w.socrates([continueTask(), continueTask()], [
      { toolCalls: [call("read", { path: "label.png" })] },
      final({ full_answer: "It says ORCHID." }),
      final({ full_answer: "The label said ORCHID." }),
    ]);
    model.vision = true;
    await socrates.handle("What does label.png say?");
    const result = model.requests[1]!.messages.at(-1)!;
    expect(result).toMatchObject({ role: "tool", content: "label.png — image, 400×400 PNG, 11 KB, shown below.", images: [{ mediaType: "image/png", data: png.toString("base64") }] });

    // A later turn sees what was read, as text; it reads the file again to look.
    await socrates.handle("And what did it say?");
    const later = model.requests[2]!;
    expect(contextText(later)).toContain("label.png — image, 400×400 PNG");
    expect(JSON.stringify(later.messages)).not.toContain(png.toString("base64").slice(0, 40));
  });

  it("never sends an image to a model that cannot see", async () => {
    const w = await world({ files: { "label.png": png } });
    const { socrates, model } = w.socrates([continueTask()], [{ toolCalls: [call("read", { path: "label.png" })] }, final()]);
    await socrates.handle("What does label.png say?");
    const result = model.requests[1]!.messages.at(-1)!;
    expect(result).not.toHaveProperty("images");
    expect(result.content).toContain("cannot see images");
  });
});

describe("many images in one turn", () => {
  it("keeps the newest screenshots in a batch and says what it dropped", async () => {
    const w = await world({ files: { "label.png": png } });
    const reads = Array.from({ length: 9 }, () => ({ toolCalls: [call("read", { path: "label.png" })] }));
    const { socrates, model } = w.socrates([continueTask()], [...reads, final({ full_answer: "Done." })]);
    model.vision = true;
    await socrates.handle("Look at it nine times.");
    const shown = (request: number) => model.requests[request]!.messages.filter((m) => m.role === "tool" && m.images?.length).length;
    // Up to eight stay; the ninth brings the count down to four.
    expect(shown(8)).toBe(8);
    expect(shown(9)).toBe(4);
    const tools = model.requests[9]!.messages.filter((m) => m.role === "tool");
    expect(tools[0]).not.toHaveProperty("images");
    expect(tools[0]!.content).toContain("label.png — image, 400×400 PNG, 11 KB, shown below.");
    expect(tools[0]!.content).toContain("The image this result showed is no longer shown");
    expect(tools.at(-1)).toHaveProperty("images");
  });
});

describe("attached images", () => {
  async function attached() {
    const w = await world({ files: { "notes.md": "x\n" } });
    const folder = path.join(tempDir(), "attachments");
    mkdirSync(folder);
    const file = path.join(folder, "0123456789abcdef0123456789abcdef.png");
    writeFileSync(file, png);
    writeFileSync(path.join(folder, "..", "secret.txt"), "not for tools\n");
    const attachment = { id: "0123456789abcdef0123456789abcdef", name: "label.png", path: file, media_type: "image/png" as const, width: 400, height: 400, bytes: png.length };
    return { w, folder, file, attachment };
  }

  it("saves them with the message, shows them to a model that can see, and names their paths", async () => {
    const { w, folder, file, attachment } = await attached();
    const { socrates, model } = w.socrates([continueTask()], [final({ full_answer: "It says ORCHID." })], { attachments: folder });
    model.vision = true;
    await socrates.handle("What does this say?", { attachments: [attachment] });
    const event = w.store.listEvents({ type: "user_message" }).at(-1)!;
    expect(event.payload).toMatchObject({ text: "What does this say?", attachments: [attachment] });
    const first = model.requests[0]!.messages[0]!;
    expect(first).toMatchObject({ role: "user", images: [{ mediaType: "image/png", data: png.toString("base64") }] });
    expect(contextText(model.requests[0]!)).toContain(`path: ${JSON.stringify(file)}`);
  });

  it("names them to a model that cannot see, and sends it nothing", async () => {
    const { w, folder, attachment } = await attached();
    const { socrates, model } = w.socrates([continueTask()], [final()], { attachments: folder });
    await socrates.handle("What does this say?", { attachments: [attachment] });
    expect(model.requests[0]!.messages[0]).not.toHaveProperty("images");
    expect(contextText(model.requests[0]!)).toContain("The current model cannot see images: use the attachment path with read when needed.");
  });

  it("keeps the path in later turns, so the image can be read again from there, and only the image", async () => {
    const { w, folder, file, attachment } = await attached();
    const { socrates, model } = w.socrates([continueTask(), continueTask()], [
      final({ full_answer: "Noted." }),
      { toolCalls: [call("read", { path: file }), call("read", { path: path.join(folder, "..", "secret.txt") })] },
      final({ full_answer: "It said ORCHID." }),
    ], { attachments: folder });
    model.vision = true;
    await socrates.handle("Keep this label in mind.", { attachments: [attachment] });
    await socrates.handle("What did the label I sent earlier say?");
    const later = model.requests[1]!;
    expect(later.messages[0]).not.toHaveProperty("images");
    expect(contextText(later)).toContain(JSON.stringify(file));
    const results = model.requests[2]!.messages.filter((m) => m.role === "tool");
    expect(results[0]).toMatchObject({ content: `${file} — image, 400×400 PNG, 11 KB, shown below.`, images: [{ mediaType: "image/png" }] });
    expect(results[1]!.content).not.toContain("not for tools");
  });

  it("can be the whole message: the text stays empty, and the models are told only images came", async () => {
    const { w, folder, file, attachment } = await attached();
    const { socrates, routerModel, model } = w.socrates([continueTask(), continueTask()], [
      final({ full_answer: "A label that says ORCHID." }),
      final({ full_answer: "Yes, ORCHID." }),
    ], { attachments: folder });
    model.vision = true;
    await socrates.handle("", { attachments: [attachment] });
    expect(w.store.listEvents({ type: "user_message" }).at(-1)!.payload).toEqual({ text: "", attachments: [attachment] });
    expect(contextText(routerModel.requests[0]!)).toContain("## TEXT\n```text\n\n```");
    expect(model.requests[0]!.messages[0]).toMatchObject({ role: "user", images: [{ mediaType: "image/png" }] });
    expect(contextText(model.requests[0]!)).toContain(`path: ${JSON.stringify(file)}`);

    await socrates.handle("Was it ORCHID?");
    expect(contextText(model.requests[1]!)).toContain(JSON.stringify(file));
  });

  it("tells the router about them, and keeps them findable by name in memory", async () => {
    const { w, folder, file, attachment } = await attached();
    const { socrates, routerModel, model } = w.socrates([continueTask(), continueTask()], [
      final({ full_answer: "Noted." }),
      { toolCalls: [call("context_retrieve", { action: "search", query: "label.png" })] },
      final({ full_answer: "Found it." }),
    ], { attachments: folder });
    await socrates.handle("Keep this label in mind.", { attachments: [attachment] });
    expect(contextText(routerModel.requests[0]!)).toContain('name: "label.png"');
    await socrates.handle("Which image did I send?");
    expect(contextText(routerModel.requests[1]!)).toContain('"name":"label.png"');
    const found = model.requests[2]!.messages.at(-1)!.content;
    expect(found).toContain(file);
  });
});


describe("attached images sent to a model", () => {
  const attachment = (file: string, width: number, height: number, bytes: number) =>
    ({ id: "0123456789abcdef0123456789abcdef", name: "shot.png", path: file, media_type: "image/png" as const, width, height, bytes });

  it("sends a small image as it is", async () => {
    const file = path.join(tempDir(), "small.png");
    writeFileSync(file, png);
    expect(await attachmentImages([attachment(file, 400, 400, png.length)])).toEqual([{ mediaType: "image/png", data: png.toString("base64") }]);
  });

  it("sends a smaller copy of an image a provider would refuse or that would make the request too large", async () => {
    const dir = tempDir();
    const tall = path.join(dir, "tall.png");
    await sharp({ create: { width: 600, height: 8400, channels: 3, background: "#c33" } }).png().toFile(tall);
    const [shrunk] = await attachmentImages([attachment(tall, 600, 8400, 1)]);
    const meta = await sharp(Buffer.from(shrunk!.data, "base64")).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(2000);
    // Ten large attachments together stay well under a provider's request limit.
    const noisy = path.join(dir, "noisy.png");
    const raw = Buffer.alloc(1200 * 1000 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
    await sharp(raw, { raw: { width: 1200, height: 1000, channels: 3 } }).png().toFile(noisy);
    const many = await attachmentImages(Array.from({ length: 10 }, () => attachment(noisy, 1200, 1000, 1)));
    expect(many.reduce((n, i) => n + i.data.length, 0)).toBeLessThan(32 * 1024 * 1024);
    expect(readFileSync(tall).length).toBeGreaterThan(0);
  });
});
