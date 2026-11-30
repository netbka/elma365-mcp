import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { dev2DocumentServer } from "../src/employee-document-tools.js";

const config = { url: "https://dev2.example.test", token: "personal-fixture", userId: randomUUID(), environment: "dev2" };
const chunk = 512 * 1024;
async function session(fetch: typeof globalThis.fetch) {
  const server = dev2DocumentServer(config, fetch);
  const client = new Client({ name: "test", version: "1" });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return { client,
    put: async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: "stage_document_file_part", arguments: args });
      const t = (r.content as { text: string }[])[0].text;
      return r.isError ? { error: t } : JSON.parse(t);
    },
    close: async () => { await client.close(); await server.close(); },
  };
}

it("only accepts an explicit DEV2 document profile with personal HTTPS credentials", () => {
  for (const override of [{ environment: "prod" }, { environment: "test" }, { token: "" },
    { url: "http://dev2.example.test" }, { url: config.url + "/some/path" }, { userId: "" }]) {
    expect(() => dev2DocumentServer({ ...config, ...override })).toThrow("ELMA_DOCUMENT_CONFIG_INVALID");
  }
});

it("transfers the full 15 MiB in bounded ordered frames and makes exactly one personal public request", async () => {
  const total = 15 * 1024 * 1024;
  let calls = 0, confirmedHash: string | null = null;
  const s = await session(async (uri, init) => {
    calls++;
    const url = new URL(String(uri));
    expect(url.origin + url.pathname).toBe(config.url + "/pub/v1/disk/file/upload");
    confirmedHash = url.searchParams.get("hash");
    expect(confirmedHash).toMatch(/^[a-f\d-]{36}$/);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const h = new Headers(init?.headers);
    expect(h.get("authorization")).toBe("Bearer personal-fixture");
    expect(h.get("content-type")).toBe("application/octet-stream");
    expect(h.get("content-range")).toBe("bytes 0-" + total + "/" + total);
    const body = init?.body as Uint8Array;
    expect(body.length).toBe(total);
    for (let i = 0; i < total / chunk; i++) expect(body[i * chunk]).toBe(i);
    return Response.json({ success: true, hash: confirmedHash });
  });
  try {
    expect((await s.client.listTools()).tools.map(t => t.name)).toEqual(["stage_document_file_part"]);
    const args = { name: "Вложение.pdf", size: total, transferId: randomUUID() };
    for (let offset = 0; offset < total; offset += chunk) {
      const result = await s.put({ ...args, offset, contentBase64: Buffer.alloc(chunk, offset / chunk).toString("base64") });
      if (offset + chunk < total) {
        expect(result).toEqual({ received: offset + chunk });
        expect(calls).toBe(0);
      } else {
        expect(result).toMatchObject({ name: args.name, hash: confirmedHash });
        expect(Date.parse(result.expiresAt) - Date.now()).toBeGreaterThan(3590000);
      }
    }
    expect(calls).toBe(1);
    expect((await s.put({ ...args, offset: 0, contentBase64: Buffer.alloc(chunk).toString("base64") })).error).toBeTruthy();
    expect(calls).toBe(1);
  } finally { await s.close(); }
});

it("rejects duplicate, reordered, interleaved, oversize or malformed inputs without sending bytes", async () => {
  let calls = 0;
  const s = await session(async () => { calls++; return new Response(null); });
  const args = { name: "test.docx", size: chunk + 1, transferId: randomUUID() };
  const base = { ...args, offset: 0, contentBase64: Buffer.alloc(chunk).toString("base64") };
  try {
    for (const change of [{ name: "../test.docx" }, { name: "test.exe" }, { name: "x\u202etest.docx" },
      { size: 16 * 1024 * 1024 }, { contentBase64: "a===" }, { offset: chunk, contentBase64: "YQ==" }]) {
      expect((await s.put({ ...base, ...change })).error).toBeTruthy();
    }
    expect(await s.put(base)).toEqual({ received: chunk });
    expect((await s.put(base)).error).toBeTruthy();
    expect((await s.put({ ...base, transferId: randomUUID() })).error).toBeTruthy();
    expect((await s.put({ ...args, offset: chunk, name: "wrong.xlsx", contentBase64: "YQ==" })).error).toBeTruthy();
    expect(calls).toBe(0);
    expect((await s.put({ ...args, offset: chunk, contentBase64: "YQ==" })).hash).toBeTruthy();
    expect(calls).toBe(1);
  } finally { await s.close(); }
});

it("does not acknowledge incomplete uploads, unexpected bodies, transport errors, or disclosure of upstream details", async () => {
  for (const response of [new Response("private", { status: 206 }), new Response("private", { status: 500 }),
    Response.json({ success: false, error: "private" }), Response.json({ success: true, hash: randomUUID() }),
    new Response("<html>private</html>"), new Response("x".repeat(8200)), null, new Response("private", { status: 403 })]) {
    let calls = 0;
    const s = await session(async () => { calls++; if (!response) throw Error("private"); return response; });
    try {
      const args = { name: "test.xlsx", size: 1, transferId: randomUUID(), offset: 0, contentBase64: "YQ==" };
      expect(await s.put(args)).toEqual({ error: response?.status === 403 ? "ELMA_ACCESS_DENIED" : "ELMA_DOCUMENT_UPLOAD_UNCONFIRMED" });
      expect((await s.put(args)).error).toBe("ELMA_DOCUMENT_TRANSFER_INVALID");
      expect(calls).toBe(1);
    } finally { await s.close(); }
  }
});
