import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const MAX_BYTES = 15 * 1024 * 1024;
const CHUNK = 512 * 1024;
const name = z.string().min(1).max(120).refine(value =>
  value === value.trim() && !/[\\/<>:"|?*\p{Cc}\p{Cf}]/u.test(value) &&
  !value.startsWith(".") && /\.(pdf|docx|xlsx)$/iu.test(value));
const input = {
  name,
  transferId: z.string().uuid(),
  size: z.number().int().min(1).max(MAX_BYTES),
  offset: z.number().int().min(0).max(MAX_BYTES - 1),
  contentBase64: z.string().min(4).max(4 * Math.ceil(CHUNK / 3)),
};

export interface DocumentConfig { environment: string; url: string; userId: string; token: string }
const err = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

async function confirmed(response: Response, hash: string) {
  if (response.status !== 200 || response.headers.get("content-type")?.includes("text/html")) {
    await response.body?.cancel().catch(() => {});
    return false;
  }
  if (!response.body) return true;
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 8192) { await reader.cancel(); return false; }
    parts.push(value);
  }
  if (!length) return true;
  const result = JSON.parse(Buffer.concat(parts).toString("utf8"));
  return result?.success === true && (result.hash === undefined || result.hash === hash);
}

/** Separate from the employee read entrypoint; uploads never accept an HTTP URL, a path or an ELMA record id. */
export function dev2DocumentServer(config: DocumentConfig, transport: typeof fetch = fetch) {
  const url = URL.canParse(config.url) ? new URL(config.url) : null;
  if (config.environment !== "dev2" || !url || url.protocol !== "https:" || url.origin !== config.url ||
      !z.string().uuid().safeParse(config.userId).success || !/^[\x21-\x7e]+$/.test(config.token)) {
    throw new Error("ELMA_DOCUMENT_CONFIG_INVALID");
  }
  const server = new McpServer({ name: "elma365-personal-dev2-documents", version: "0.3.0" });
  let pending: { transferId: string; name: string; body: Uint8Array<ArrayBuffer>; offset: number } | undefined;
  const startedTransfers = new Set<string>();
  server.tool("stage_document_file_part", "Передать очередную часть файла. Когда все части получены, загрузить файл во временное хранилище ELMA DEV2.",
    input, async ({ name, transferId, size, offset, contentBase64 }) => {
      const bytes = Buffer.from(contentBase64, "base64");
      if (bytes.length !== Math.min(CHUNK, size - offset) || bytes.toString("base64") !== contentBase64)
        return err("ELMA_DOCUMENT_INPUT_INVALID");
      if (!pending) {
        if (offset !== 0 || startedTransfers.has(transferId) || startedTransfers.size >= 32)
          return err("ELMA_DOCUMENT_TRANSFER_INVALID");
        startedTransfers.add(transferId);
        pending = { transferId, name, body: new Uint8Array(size), offset: 0 };
      }
      if (pending.transferId !== transferId || pending.name !== name || pending.body.length !== size ||
          pending.offset !== offset) return err("ELMA_DOCUMENT_TRANSFER_INVALID");
      pending.body.set(bytes, offset);
      pending.offset += bytes.length;
      if (pending.offset < size) {
        return { content: [{ type: "text", text: JSON.stringify({ received: pending.offset }) }] };
      }
      const body = pending.body;
      pending = undefined;
      const hash = randomUUID();
      const started = Date.now();
      try {
        // ELMA uses the exclusive end offset for whole-file uploads, e.g. bytes 0-1000/1000.
        const response = await transport(url.origin + "/pub/v1/disk/file/upload?hash=" + hash, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
          headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/octet-stream",
            "Content-Range": "bytes 0-" + size + "/" + size },
          body,
        });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => {});
          return err("ELMA_ACCESS_DENIED");
        }
        if (!await confirmed(response, hash)) return err("ELMA_DOCUMENT_UPLOAD_UNCONFIRMED");
        const result = { name, hash, expiresAt: new Date(started + 60 * 60 * 1000).toISOString() };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch {
        return err("ELMA_DOCUMENT_UPLOAD_UNCONFIRMED");
      }
    });
  return server;
}
