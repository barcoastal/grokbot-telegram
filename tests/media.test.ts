import { describe, expect, it } from "vitest";
import { extractAttachments, resolveAttachments, TELEGRAM_GET_FILE_LIMIT_BYTES } from "../src/core/media.js";
import { createTelegramClient } from "../src/core/telegram.js";
import type { TelegramMessage, WakeEvent } from "../src/core/types.js";
import { createFetchMock, createTestApp, defaultResponse, dmUpdate, postUpdate } from "./helpers.js";

const TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi";

function wakes(calls: { url: string; body: unknown }[]): WakeEvent[] {
  return calls.filter((item) => item.url.startsWith("https://grok.example/hook")).map((item) => item.body as WakeEvent);
}

function base(extra: Partial<TelegramMessage>): TelegramMessage {
  return { message_id: 1, chat: { id: 42, type: "private" }, ...extra };
}

describe("extractAttachments", () => {
  it("takes the largest photo size", () => {
    const list = extractAttachments(base({
      photo: [
        { file_id: "small", file_unique_id: "u1", width: 90, height: 90, file_size: 1000 },
        { file_id: "big", file_unique_id: "u3", width: 1280, height: 960, file_size: 90_000 },
        { file_id: "mid", file_unique_id: "u2", width: 320, height: 240, file_size: 9000 },
      ],
    }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "photo", file_id: "big", width: 1280, height: 960, file_size: 90_000, downloadable: true });
  });

  it("reads document, voice, audio and video_note fields", () => {
    const list = extractAttachments(base({
      document: { file_id: "doc1", file_name: "brief\u202e.pdf", mime_type: "application/pdf", file_size: 5000 },
      voice: { file_id: "v1", duration: 12, mime_type: "audio/ogg", file_size: 2000 },
      audio: { file_id: "a1", duration: 200, mime_type: "audio/mpeg", file_name: "song.mp3" },
      video_note: { file_id: "vn1", duration: 9, length: 240 },
    }));
    expect(list.map((item) => item.kind)).toEqual(["document", "voice", "audio", "video_note"]);
    expect(list[0]).toMatchObject({ file_name: "brief.pdf", mime_type: "application/pdf" });
    expect(list[1]).toMatchObject({ duration: 12, mime_type: "audio/ogg" });
    expect(list[3]).toMatchObject({ width: 240, height: 240 });
  });

  it("marks files over the 20 MB getFile limit and skips malformed or unknown parts", () => {
    const list = extractAttachments(base({
      document: { file_id: "huge", file_size: TELEGRAM_GET_FILE_LIMIT_BYTES + 1 },
      voice: { file_id: "bad id with spaces" },
      audio: "not an object",
      sticker: { file_id: "s1" },
      poll: { id: "p" },
    }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ file_id: "huge", too_large: true, downloadable: false, error: "file_too_large_for_bot_api" });
  });

  it("reports an animation once, not also as its document", () => {
    const list = extractAttachments(base({ animation: { file_id: "gif" }, document: { file_id: "gif" } }));
    expect(list.map((item) => item.kind)).toEqual(["animation"]);
  });
});

describe("resolveAttachments", () => {
  it("records getFile failures without throwing", async () => {
    const list = extractAttachments(base({ voice: { file_id: "v1" }, document: { file_id: "d1" } }));
    const resolved = await resolveAttachments({
      getFile: async (id) => id === "v1"
        ? { ok: false, description: "Bad Request: file is too big", status: 400 }
        : Promise.reject(new Error("boom")),
    }, list);
    const byId = Object.fromEntries(resolved.map((item) => [item.file_id, item]));
    expect(byId.v1).toMatchObject({ downloadable: false, too_large: true, error: "file_too_large_for_bot_api" });
    expect(byId.d1).toMatchObject({ downloadable: false, error: "get_file_failed" });
  });

  it("never calls getFile for a file already known to be too large", async () => {
    let calls = 0;
    const list = extractAttachments(base({ document: { file_id: "huge", file_size: TELEGRAM_GET_FILE_LIMIT_BYTES * 2 } }));
    await resolveAttachments({ getFile: async () => { calls += 1; return { ok: true, filePath: "x", fileSize: 1 }; } }, list);
    expect(calls).toBe(0);
  });
});

describe("TelegramClient.getFile", () => {
  it("returns only the relative file_path, never a URL", async () => {
    const mock = createFetchMock(() => Response.json({ ok: true, result: { file_id: "f", file_path: "documents/file_7.pdf", file_size: 99 } }));
    const client = createTelegramClient({ token: TOKEN, fetchImpl: mock.fetchImpl });
    const result = await client.getFile("f");
    expect(result).toEqual({ ok: true, filePath: "documents/file_7.pdf", fileSize: 99 });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(mock.calls[0]?.body).toEqual({ file_id: "f" });
  });

  it("rejects a bad file_id without calling Telegram, and rejects odd paths", async () => {
    const mock = createFetchMock(() => Response.json({ ok: true, result: { file_path: "../etc/passwd" } }));
    const client = createTelegramClient({ token: TOKEN, fetchImpl: mock.fetchImpl });
    expect(await client.getFile("../x")).toMatchObject({ ok: false, description: "bad_file_id" });
    expect(mock.calls).toHaveLength(0);
    expect(await client.getFile("ok")).toEqual({ ok: true, filePath: null, fileSize: null });
  });
});

describe("media in the wake payload", () => {
  it("forwards a captioned document with its file metadata and full caption", async () => {
    const app = createTestApp();
    const caption = "x".repeat(1021);
    await postUpdate(app.deps, app.tasks, dmUpdate("", 1, {
      text: undefined,
      caption,
      document: { file_id: "BQACAgQAAxkBAAIB", file_unique_id: "AgADxyz", file_name: "brief.docx", mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", file_size: 48213 },
    }));
    const [wake] = wakes(app.calls);
    expect(wake?.message.text).toBe(caption);
    expect(wake?.message.media).toEqual(["document"]);
    expect(wake?.message.text_source).toBe("caption");
    expect(wake?.message.text_length).toBe(1021);
    expect(wake?.message.text_truncated).toBe(false);
    expect(wake?.message.near_telegram_limit).toBe(true);
    expect(wake?.message.attachments).toEqual([{
      kind: "document",
      file_id: "BQACAgQAAxkBAAIB",
      file_unique_id: "AgADxyz",
      file_name: "brief.docx",
      mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      file_size: 48213,
      duration: null,
      width: null,
      height: null,
      too_large: false,
      downloadable: true,
      file_path: "files/BQACAgQAAxkBAAIB.bin",
      error: null,
    }]);
    const getFile = app.calls.filter((item) => item.url.endsWith("/getFile"));
    expect(getFile).toHaveLength(1);
  });

  it("wakes for a voice note with no text", async () => {
    const app = createTestApp();
    await postUpdate(app.deps, app.tasks, dmUpdate("", 1, { text: undefined, voice: { file_id: "AwACAgQ", duration: 7, mime_type: "audio/ogg", file_size: 30000 } }));
    const [wake] = wakes(app.calls);
    expect(wake?.message.text).toBe("");
    expect(wake?.message.text_source).toBeNull();
    expect(wake?.message.attachments[0]).toMatchObject({ kind: "voice", downloadable: true, duration: 7 });
  });

  it("still forwards the wake when getFile fails", async () => {
    const mock = createFetchMock((call) => call.url.endsWith("/getFile")
      ? Response.json({ ok: false, error_code: 400, description: "Bad Request: wrong file_id" }, { status: 400 })
      : defaultResponse(call, 0));
    const app = createTestApp({ fetchImpl: mock.fetchImpl });
    await postUpdate(app.deps, app.tasks, dmUpdate("", 1, { text: undefined, photo: [{ file_id: "p1", width: 10, height: 10 }] }));
    const [wake] = wakes(mock.calls);
    expect(wake?.message.attachments[0]).toMatchObject({ kind: "photo", downloadable: false, error: "get_file_failed: Bad Request: wrong file_id" });
  });

  it("keeps a full 4096-character message and longer context entries", async () => {
    const app = createTestApp();
    const text = "y".repeat(4096);
    await postUpdate(app.deps, app.tasks, dmUpdate(text, 1));
    await postUpdate(app.deps, app.tasks, dmUpdate("next part", 2));
    const [first, second] = wakes(app.calls);
    expect(first?.message.text.length).toBe(4096);
    expect(first?.message.text_truncated).toBe(false);
    expect(first?.message.near_telegram_limit).toBe(true);
    expect(first?.message.attachments).toEqual([]);
    expect(second?.short_term.find((item) => item.message_id === 11)?.text.length).toBe(4096);
  });
});
