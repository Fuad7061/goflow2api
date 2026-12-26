import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { attachTempMeta, publicUrl, saveImage, type TempLinkMeta } from "./store.js";
import { uploadToTempHost } from "./temp-upload.js";
import { config } from "./config.js";

type Image = {
  buffer: Buffer;
  contentType: string;
  account?: string;
  resolution?: "1k" | "2k";
};

export type HostedItem = {
  id: string;
  url: string;
  directUrl: string | null;
  storedLocally: boolean;
  tmp?: TempLinkMeta;
  tmpError?: string;
  resolution?: "1k" | "2k";
  account?: string;
};

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

export async function hostedUrls(
  images: Image[],
  meta?: { prompt?: string; model?: string; uploadTmp?: boolean; tempProvider?: "auto" | "litterbox" | "tmpfiles"; tempExpireHours?: number; keepLocal?: boolean; baseUrl?: string }
): Promise<string[]> {
  const items = await hostedItems(images, meta);
  return items.map((item) => item.url);
}

export async function hostedItems(
  images: Image[],
  meta?: { prompt?: string; model?: string; uploadTmp?: boolean; tempProvider?: "auto" | "litterbox" | "tmpfiles"; tempExpireHours?: number; keepLocal?: boolean; baseUrl?: string }
): Promise<HostedItem[]> {
  const shouldUpload = meta?.uploadTmp ?? config.tempUploadEnabled;
  const keepLocal = meta?.keepLocal ?? config.keepLocalCopy;

  return Promise.all(
    images.map(async ({ buffer, contentType, account, resolution }) => {
      const ext = EXT[contentType.split(";")[0].trim().toLowerCase()] || "jpg";
      const tempId = randomUUID();
      let tmp: TempLinkMeta | undefined;
      let tmpError: string | undefined;

      // Priority 1: upload to 3rd-party temp host first (saves VPS disk storage).
      if (shouldUpload) {
        try {
          tmp = await uploadToTempHost(buffer, `${tempId}.${ext}`, contentType, {
            provider: meta?.tempProvider,
            expireHours: meta?.tempExpireHours,
          });
        } catch (err) {
          tmpError = String((err as Error)?.message || err).slice(0, 200);
          console.error("temp host upload failed for " + tempId + ": " + tmpError);
        }
      }

      // Only persist locally if keepLocalCopy=true OR temp host upload did not produce a link.
      let id = tempId;
      let directUrl: string | null = null;
      let storedLocally = false;
      if (keepLocal || !tmp) {
        const saved = await saveImage(buffer, contentType, {
          prompt: meta?.prompt,
          model: meta?.model,
          account,
        });
        id = saved.id;
        directUrl = publicUrl(saved.id, saved.ext, meta?.baseUrl);
        storedLocally = true;
        if (tmp) attachTempMeta(saved.id, tmp);
      }

      return {
        id,
        // External temp host link takes priority when available.
        url: tmp?.directUrl || directUrl!,
        directUrl: tmp?.directUrl || directUrl,
        storedLocally,
        tmp,
        tmpError,
        resolution,
        account,
      };
    })
  );
}

function* base64Chunks(images: Image[], prompt: string, created: number) {
  const step = 48 * 1024;
  const suffix = `","revised_prompt":${JSON.stringify(prompt)}}`;
  yield `{"created":${created},"data":[`;
  for (const [i, { buffer }] of images.entries()) {
    yield (i ? "," : "") + '{"b64_json":"';
    for (let offset = 0; offset < buffer.length; offset += step) {
      yield buffer.toString("base64", offset, offset + step);
    }
    yield suffix;
  }
  yield "]}";
}

export async function imageResponse(
  images: Image[],
  prompt: string,
  format: string,
  meta?: { model?: string; uploadTmp?: boolean; tempProvider?: "auto" | "litterbox" | "tmpfiles"; tempExpireHours?: number; keepLocal?: boolean; baseUrl?: string }
) {
  const created = Math.floor(Date.now() / 1000);
  if (format === "b64_json") {
    return Readable.from(base64Chunks(images, prompt, created), { objectMode: false });
  }
  const items = await hostedItems(images, { prompt, ...meta });
  return {
    created,
    data: items.map((item) => ({
      url: item.url,
      ...(item.directUrl ? { direct_url: item.directUrl } : {}),
      stored_locally: item.storedLocally,
      ...(item.tmp
        ? {
            tmpfile_url: item.tmp.url,
            tmpfile_direct_url: item.tmp.directUrl,
            tmpfile_provider: item.tmp.provider,
            expires_at: item.tmp.expiresAt,
          }
        : {}),
      ...(item.tmpError ? { tmpfile_error: item.tmpError } : {}),
      ...(item.resolution ? { resolution: item.resolution } : {}),
      ...(item.account ? { account: item.account } : {}),
      revised_prompt: prompt,
    })),
  };
}
