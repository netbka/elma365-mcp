import type { Page } from "playwright";
import { z } from "zod";
import { designerBaseUrl } from "./session.js";

/** Код раздела, приложения или процесса как один сегмент адреса, например contract_management.contracts. */
export const codeSegment = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u);

export function textReply(value: unknown, isError = false) {
  return { ...(isError ? { isError } : {}), content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** Same-origin request on behalf of the signed-in page. Never retried: the caller decides what a failure means. */
export async function sessionCall(page: Page, method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
  return page.evaluate(async ({ url, method, body }) => {
    const response = await fetch(url, {
      method, credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body }),
    });
    const text = await response.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* ELMA reports some errors as plain text */ }
    return { status: response.status, body: parsed, error: response.ok ? "" : text.slice(0, 300) };
  }, { url: designerBaseUrl() + path, method, body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function sessionGet(page: Page, path: string, what: string): Promise<any> {
  const { status, body, error } = await sessionCall(page, "GET", path);
  if (status !== 200 || body === null) throw new Error(`${what}: HTTP ${status}${error ? ` — ${error}` : ""}`);
  return body;
}

/** Presigned storage links carry their own authorization, so no cookie or token is sent with them. */
function storageUrl(link: unknown): URL {
  const url = typeof link === "string" && link ? new URL(link, designerBaseUrl()) : null;
  if (url?.protocol !== "https:") throw new Error("ELMA вернула неподходящую ссылку на файл.");
  return url;
}

export async function downloadByHash(page: Page, hash: string): Promise<Buffer> {
  const { link } = await sessionGet(page, `/api/disk/files/${encodeURIComponent(hash)}/getlink`, "Ссылка на файл");
  const response = await fetch(storageUrl(link), { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Скачивание файла: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function uploadToStorage(page: Page, bytes: Buffer): Promise<string> {
  const target = await sessionGet(page, `/api/disk/files/putlink?size=${bytes.length}`, "Ссылка для загрузки файла");
  if (typeof target.hash !== "string" || !target.hash) throw new Error("ELMA не вернула идентификатор загрузки.");
  const response = await fetch(storageUrl(target.link), {
    method: "PUT", body: new Uint8Array(bytes), redirect: "error", signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Загрузка файла: HTTP ${response.status}`);
  return target.hash;
}
