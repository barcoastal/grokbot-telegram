import { cleanLabel } from "./text.js";
import type { TelegramClient } from "./telegram.js";
import type { TelegramMessage, WakeAttachment } from "./types.js";

/** Bot API getFile only serves files up to 20 MB. */
export const TELEGRAM_GET_FILE_LIMIT_BYTES = 20 * 1024 * 1024;

/** Telegram caps media captions at 1024 characters; clients drop or split the rest. */
export const TELEGRAM_CAPTION_LIMIT = 1024;

/** Kinds whose bytes the assistant can fetch. Others (sticker, contact, poll...) stay in `media` only. */
export const DOWNLOADABLE_KINDS = ["photo", "document", "voice", "audio", "video_note", "video", "animation"] as const;

const FILE_ID = /^[A-Za-z0-9_-]{1,256}$/;

interface RawFile {
  file_id?: unknown;
  file_unique_id?: unknown;
  file_name?: unknown;
  mime_type?: unknown;
  file_size?: unknown;
  duration?: unknown;
  width?: unknown;
  height?: unknown;
  length?: unknown;
}

function asRecord(value: unknown): RawFile | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RawFile : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function str(value: unknown, max: number): string | null {
  return typeof value === "string" ? cleanLabel(value, max) || null : null;
}

/** Largest photo size: by file_size, then by pixel count. */
function largestPhoto(sizes: unknown): RawFile | null {
  if (!Array.isArray(sizes)) return null;
  let best: RawFile | null = null;
  let bestScore = -1;
  for (const item of sizes) {
    const size = asRecord(item);
    if (!size || typeof size.file_id !== "string") continue;
    const score = (int(size.file_size) ?? 0) * 1e6 + (int(size.width) ?? 0) * (int(size.height) ?? 0);
    if (score >= bestScore) {
      best = size;
      bestScore = score;
    }
  }
  return best;
}

function toAttachment(kind: WakeAttachment["kind"], raw: RawFile | null): WakeAttachment | null {
  if (!raw || typeof raw.file_id !== "string" || !FILE_ID.test(raw.file_id)) return null;
  const fileSize = int(raw.file_size);
  const tooLarge = fileSize !== null && fileSize > TELEGRAM_GET_FILE_LIMIT_BYTES;
  const width = int(raw.width) ?? (kind === "video_note" ? int(raw.length) : null);
  const height = int(raw.height) ?? (kind === "video_note" ? int(raw.length) : null);
  return {
    kind,
    file_id: raw.file_id,
    file_unique_id: typeof raw.file_unique_id === "string" && FILE_ID.test(raw.file_unique_id) ? raw.file_unique_id : null,
    file_name: str(raw.file_name, 255),
    mime_type: str(raw.mime_type, 128),
    file_size: fileSize,
    duration: int(raw.duration),
    width,
    height,
    too_large: tooLarge,
    downloadable: !tooLarge,
    file_path: null,
    error: tooLarge ? "file_too_large_for_bot_api" : null,
  };
}

/** Every downloadable file on a message. Unknown or malformed parts are skipped, never thrown on. */
export function extractAttachments(message: TelegramMessage): WakeAttachment[] {
  const out: WakeAttachment[] = [];
  const push = (item: WakeAttachment | null) => {
    if (item) out.push(item);
  };
  try {
    if (message.photo) push(toAttachment("photo", largestPhoto(message.photo)));
    // An animation message also carries `document`; report it once, as the animation.
    if (message.animation) push(toAttachment("animation", asRecord(message.animation)));
    else if (message.document) push(toAttachment("document", asRecord(message.document)));
    if (message.voice) push(toAttachment("voice", asRecord(message.voice)));
    if (message.audio) push(toAttachment("audio", asRecord(message.audio)));
    if (message.video_note) push(toAttachment("video_note", asRecord(message.video_note)));
    if (message.video) push(toAttachment("video", asRecord(message.video)));
  } catch {
    // A shape we do not understand must never stop the wake.
  }
  return out;
}

/**
 * Ask Telegram for each file (getFile) so the wake says whether it can be downloaded.
 * Best effort and in parallel; a failure is recorded on the attachment, never thrown.
 * The download URL contains the bot token, so only `file_path` is kept, never a URL.
 */
export async function resolveAttachments(
  telegram: Pick<TelegramClient, "getFile">,
  attachments: WakeAttachment[],
): Promise<WakeAttachment[]> {
  return Promise.all(attachments.map(async (item) => {
    if (!item.downloadable) return item;
    try {
      const result = await telegram.getFile(item.file_id);
      if (!result.ok) {
        const tooBig = /too big/i.test(result.description);
        return { ...item, downloadable: false, too_large: item.too_large || tooBig, error: tooBig ? "file_too_large_for_bot_api" : `get_file_failed: ${result.description.slice(0, 120)}` };
      }
      const size = item.file_size ?? result.fileSize;
      const tooLarge = size !== null && size > TELEGRAM_GET_FILE_LIMIT_BYTES;
      return {
        ...item,
        file_size: size,
        file_path: result.filePath,
        too_large: tooLarge,
        downloadable: !tooLarge && result.filePath !== null,
        error: tooLarge ? "file_too_large_for_bot_api" : result.filePath === null ? "no_file_path" : null,
      };
    } catch {
      return { ...item, downloadable: false, error: "get_file_failed" };
    }
  }));
}
