import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTaskActions } from "../src/tools/tasks.js";
import { registerInstanceTools } from "../src/tools/instances.js";
import { registerSubstitutionTools } from "../src/tools/substitutions.js";
import { registerDocTemplateTools } from "../src/tools/doc-templates.js";
import { registerProcessDesigner } from "../src/tools/process-designer.js";
import { hasFunctions } from "../src/tools/process-runtime.js";
import { readZipEntry } from "../src/designer/zip.js";
import { getPage } from "../src/designer/session.js";

vi.mock("../src/designer/session.js", () => ({ getPage: vi.fn(), designerBaseUrl: () => "https://example.invalid" }));

const uid = (n: number) => `80000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Handler = (path: string, method: string, body: any, url: URL) => unknown;
let c: Client;
let server: McpServer;
let sent: { method: string; path: string; body: any }[];
let dir: string;

/** One fake ELMA for both the public API and the signed-in session; a thrown Response is returned as is. */
function elma(handler: Handler) {
  sent = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    sent.push({ method: init?.method ?? "GET", path: url.pathname, body });
    const reply = handler(url.pathname, init?.method ?? "GET", body, url);
    return reply instanceof Response ? reply : Response.json(reply ?? {});
  });
}
async function call(name: string, args: Record<string, unknown>) {
  const result = await c.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0].text;
  let json: any;
  try { json = JSON.parse(text); } catch { /* error text */ }
  return { error: !!result.isError, text, json };
}
const writes = (suffix: string) => sent.filter(r => r.method !== "GET" && r.path.endsWith(suffix));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "elma-mcp-"));
  vi.stubEnv("ELMA365_DOMAIN", "example.invalid");
  vi.stubEnv("ELMA365_TOKEN", "test");
  vi.stubEnv("ELMA365_DESIGNER_EMAIL", "designer@example.invalid");
  vi.stubEnv("ELMA365_DESIGNER_PASSWORD", "test");
  vi.mocked(getPage).mockResolvedValue({ evaluate: async (fn: (a: unknown) => unknown, arg: unknown) => fn(arg) } as never);
  c = new Client({ name: "test", version: "1" });
  server = new McpServer({ name: "test", version: "1" });
  for (const register of [registerTaskActions, registerInstanceTools, registerSubstitutionTools, registerDocTemplateTools, registerProcessDesigner]) register(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await c.connect(ct);
});
afterEach(async () => {
  await c.close();
  await server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("reassign_task (#5)", () => {
  const [task, instance, from, absent, substitute] = [1, 2, 3, 4, 5].map(uid);
  const args = { id: task, instanceId: instance, userId: absent };
  const period = { begin: new Date(Date.now() - 1e6).toISOString(), end: new Date(Date.now() + 1e6).toISOString() };
  function setup(over: Record<string, unknown> | null, receiver = absent) {
    let performer = from;
    elma((path, method) => {
      if (path === "/api/auth/substitutions/list") {
        return { result: over ? [{ __id: uid(9), type: [{ code: "full" }], absent, replacement: substitute, ...period, ...over }] : [] };
      }
      if (path.endsWith("/reassign") && method === "POST") { performer = receiver; return { success: true }; }
      return { data: { __id: task, instance: { __id: instance }, performers: [performer] } };
    });
  }

  it.each([[true, "задачу получит заместитель"], [false, "останется у самого сотрудника"]])(
    "stops before an absent user and names the substitute (redirect %s)", async (reassignTasksOnStart, reason) => {
      setup({ reassignTasksOnStart });
      const result = await call("reassign_task", args);
      expect(result.error).toBe(true);
      expect(result.json.reason).toContain(reason);
      expect(result.json.substitutions[0]).toMatchObject({ substituteId: substitute, ...period });
      expect(writes("/reassign")).toHaveLength(0);
    });

  it("reports the actual performer when the substitute gets the task", async () => {
    setup({ reassignTasksOnStart: true }, substitute);
    const { json } = await call("reassign_task", { ...args, allowAbsent: true, comment: "x" });
    expect(json).toMatchObject({ reassigned: true, differsFromRequested: true, actualPerformers: [substitute], previousPerformers: [from] });
    expect(writes("/reassign").map(w => w.body)).toEqual([{ instanceId: instance, userId: absent, comment: "x" }]);
  });

  it.each([{ isInterrupted: true }, { __deletedAt: period.begin }, { end: period.begin }, { absent: uid(8) }])(
    "ignores a substitution that is not in force: %j", async over => {
      setup(over);
      expect((await call("reassign_task", args)).json).toMatchObject({ reassigned: true, differsFromRequested: false, substitutions: [] });
    });

  it("does not take a task that already belongs to someone else", async () => {
    setup(null);
    const result = await call("reassign_task", { ...args, expectedPerformerId: uid(7) });
    expect(result.text).toContain(from);
    expect(writes("/reassign")).toHaveLength(0);
  });

  it("works with the API token alone and says the check was not made", async () => {
    setup(null);
    vi.stubEnv("ELMA365_DESIGNER_EMAIL", "");
    const { json } = await call("reassign_task", args);
    expect(json.reassigned).toBe(true);
    expect(json.substitutionCheck).toContain("не выполнена");
  });

  it("does not claim success when the performer did not change", async () => {
    setup(null, from);
    const result = await call("reassign_task", args);
    expect(result.error).toBe(true);
    expect(result.json.reassigned).toBe(false);
  });
});

describe("process instances (#8)", () => {
  const item = { id: uid(1), namespace: "sales", code: "orders" };
  const row = (n: number, over: Record<string, unknown> = {}) => ({
    __id: uid(n), __name: "run", __state: "wait", __template: { namespace: "sales", code: "approve", version: 1 }, __item: item,
    __parent: null, __createdAt: `2026-12-25T00:00:${n}Z`, __tasks: {}, ...over,
  });
  function setup(rows: any[], failInterrupt = false) {
    elma((path, method, _b, url) => {
      if (path.endsWith("/interrupt") && method === "POST") {
        if (failInterrupt) return new Response("нет прав", { status: 403 });
        rows.find(r => path.includes(r.__id)).__state = "cancel";
        return { success: true };
      }
      if (path === "/api/bpm/instances/history") {
        const [{ field }, { const: value }] = JSON.parse(url.searchParams.get("q")!).eq;
        const found = rows.filter(r => (field === "__item,id" ? r.__item?.id : r.__parent?.id) === value);
        const from = Number(url.searchParams.get("from"));
        return { total: found.length, result: found.slice(from, from + Number(url.searchParams.get("size"))) };
      }
      return rows.find(r => path.endsWith(r.__id));
    });
  }
  const child = row(20, { __parent: { id: uid(10) }, __item: null, __template: { namespace: "sales", code: "sub" } });

  it("lists every page, open tasks and nested runs that do not reference the item", async () => {
    const tasks = { a: { __id: uid(50), state: "in_progress", performers: [uid(3)] }, b: { __id: uid(51), state: "closed" } };
    setup([row(10, { __tasks: tasks }), child, ...Array.from({ length: 100 }, (_, i) => row(100 + i, { __state: "done" }))]);
    const all = (await call("list_process_instances", { ...item, itemId: item.id })).json;
    expect(all.total).toBe(102);
    const running = (await call("list_process_instances", { ...item, itemId: item.id, onlyRunning: true })).json.instances;
    expect(running.map((i: any) => i.id)).toEqual([uid(10), uid(20)]);
    expect(running[0]).toMatchObject({ nestedIds: [uid(20)], openTasks: [{ id: uid(50), performers: [uid(3)] }] });
  });

  it("only previews without confirm, then interrupts one duplicate and names the nested run left behind", async () => {
    setup([row(10), row(11), child]);
    const args = { instanceId: uid(10), comment: "дубль" };
    expect((await call("interrupt_process_instance", args)).json).toMatchObject({ preview: true, interrupted: false, isLastRunningRun: false });
    expect(writes("/interrupt")).toHaveLength(0);
    const done = (await call("interrupt_process_instance", { ...args, confirm: true })).json;
    expect(done).toMatchObject({ interrupted: true, state: "cancel", nestedStillRunning: [{ id: uid(20) }] });
    expect(writes("/interrupt")).toEqual([{ method: "POST", path: `/pub/v1/bpm/instance/${uid(10)}/interrupt`, body: { comment: "дубль" } }]);
  });

  it("protects the last running run; a failed one or another process does not count as its replacement", async () => {
    setup([row(10), row(11, { __state: "error" }), row(12, { __template: { namespace: "sales", code: "other" } })]);
    const args = { instanceId: uid(10), comment: "x", confirm: true };
    expect((await call("interrupt_process_instance", args)).error).toBe(true);
    expect(writes("/interrupt")).toHaveLength(0);
    expect((await call("interrupt_process_instance", { ...args, allowLastRun: true })).json.interrupted).toBe(true);
  });

  it("reports a refused interruption and does not repeat it", async () => {
    setup([row(10), row(11)], true);
    const result = await call("interrupt_process_instance", { instanceId: uid(10), comment: "x", confirm: true });
    expect(result.text).toContain("403");
    expect(writes("/interrupt")).toHaveLength(1);
  });
});

describe("document templates (#4)", () => {
  const id = uid(1);
  const oldBytes = Buffer.from("PK old");
  const field = (code: string, type = "STRING") => ({ code, type, array: false, data: { mask: code } });
  function setup(content: Record<string, string> = { $name: "simple", rows: "array" }) {
    const blobs = new Map<string, Buffer>([["h-old", oldBytes]]);
    const state = { name: "Договор", hash: "h-old", updatedAt: "1", variables: [field("name"), field("gone")] as any[] };
    elma((path, method, body, url) => {
      if (path === "/api/disk/files/putlink") return { hash: "h-new", link: "/s3/h-new" };
      if (path === "/s3/h-new" && method === "PUT") { blobs.set("h-new", Buffer.from(body)); return {}; }
      if (path.startsWith("/s3/")) return new Response(new Uint8Array(blobs.get(path.slice(4))!));
      const link = path.match(/files\/(.+)\/getlink$/);
      if (link) return { link: "/s3/" + link[1] };
      if (path.startsWith("/api/disk/files/")) return { __id: "f", __name: "a.docx", hash: state.hash, size: blobs.get(state.hash)!.length };
      if (path.endsWith("/parse")) return { variables: content };
      if (method === "PUT") Object.assign(state, { hash: body.file_hash, variables: body.variables });
      return { __id: id, __name: state.name, namespace: "sales.orders", extension: "docx", fileId: "file-" + state.hash, variables: state.variables };
    });
    return state;
  }
  const digest = async () => (await call("get_doc_template", { id })).json.digest;
  async function args(extra = {}) {
    const filePath = join(dir, "new.docx");
    await writeFile(filePath, "PK new");
    return { id, expectedDigest: await digest(), filePath, backupPath: join(dir, "old.docx"), ...extra };
  }
  const saves = () => sent.filter(r => r.method === "PUT" && r.path === "/api/templater/doctemplates/" + id);

  it("replaces the file, keeps known fields, types new ones and backs up the old file", async () => {
    const state = setup();
    const { json } = await call("replace_doc_template", await args({ variables: [{ code: "rows", type: "FLOAT" }] }));
    expect(json.variables).toEqual({
      added: [{ code: "rows", type: "FLOAT", array: true }], removed: [{ code: "gone", type: "STRING", array: false }], changed: [] });
    expect(state.variables[0]).toEqual(field("name"));
    expect(json.previousVariables).toEqual([field("name"), field("gone")]);
    expect(await readFile(json.backupPath, "utf8")).toBe("PK old");
    expect(saves()).toHaveLength(1);
  });

  it.each([
    ["an untyped variable", {}, "rows"],
    ["a changed template", { variables: [{ code: "rows", type: "FLOAT" }], expectedDigest: "0".repeat(64) }, "изменился"],
  ])("does not touch the template for %s", async (_n, extra, message) => {
    setup();
    const result = await call("replace_doc_template", await args(extra));
    expect(result.error).toBe(true);
    expect(result.text).toContain(message);
    expect(saves()).toHaveLength(0);
    await expect(readFile(join(dir, "old.docx"))).rejects.toThrow();
  });

  it("does not overwrite an existing backup or download", async () => {
    setup({ name: "simple" });
    const input = await args();
    await writeFile(input.backupPath, "keep");
    expect((await call("replace_doc_template", input)).error).toBe(true);
    expect((await call("download_doc_template", { id, path: input.backupPath })).error).toBe(true);
    expect(await readFile(input.backupPath, "utf8")).toBe("keep");
    expect(saves()).toHaveLength(0);
  });
});

function zip(entries: Record<string, Buffer>): Buffer {
  const files: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(entries)) {
    const packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(Buffer.byteLength(name), 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt16LE(Buffer.byteLength(name), 28);
    central.writeUInt32LE(offset, 42);
    files.push(local, Buffer.from(name), packed);
    index.push(central, Buffer.from(name));
    offset += 30 + Buffer.byteLength(name) + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(index.length / 2, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...index, end]);
}

describe("process runtime (#7)", () => {
  const id = uid(1);
  const source = "async function run() {}\n";
  function backend(state: { version: number; draft: boolean; scripts: string; settings?: unknown }, compiled: string) {
    const runtime = Buffer.from(JSON.stringify({ scripts: compiled }));
    const archive = zip({ "/processor.zip": zip({ "resources/sales.orders/template/approve.runtime": runtime }) });
    const template = () => ({ __id: id, namespace: "sales.orders", code: "approve", process: { a: { loop: "none" } }, context: [], forms: [], settings: {}, ...state });
    elma(path => {
      if (path.endsWith("/lock")) return new Response(null, { status: 404 });
      if (path.endsWith("/to-file")) return { __id: uid(2), status: "new" };
      if (path.startsWith("/api/exchange/task/")) return { __id: uid(2), status: "success", result: { info: { file: { hash: "pkg" } } } };
      if (path.endsWith("/getlink")) return { link: "/s3/pkg" };
      if (path === "/s3/pkg") return new Response(new Uint8Array(archive));
      return template();
    });
  }

  it.each([["var a;", true], ["", false]])("compares the source with the exported code %j", async (compiled, ok) => {
    backend({ version: 3, draft: false, scripts: source }, compiled);
    const { json } = await call("get_process_runtime", { namespace: "sales.orders", code: "approve" });
    expect(json).toMatchObject({ version: 3, sourceHasFunctions: true, ok });
    expect(sent.some(r => r.path === "/api/exchange/export/application/sales/orders/to-file")).toBe(true);
  });

  it("does not mistake a commented sample for code", () => {
    expect(hasFunctions("/** function a() {} */\n// const b = () => 1\n")).toBe(false);
    expect(hasFunctions("const url = 'https://x'; const f = () => 1;")).toBe(true);
    expect(() => readZipEntry(Buffer.from("not a zip archive at all"), "a")).toThrow("ZIP");
  });

  /** A Designer that keeps the edited text and saves or publishes it, dropping loop: "none" as the real one does. */
  function designer(state: { version: number; draft: boolean; scripts: string; process?: unknown; settings?: unknown }, extra: object = {}) {
    let text = state.scripts;
    let focused = false;
    const base = "https://example.invalid/api/bpm/templates/";
    const waiting: { match: (r: unknown) => boolean; done: (r: unknown) => void }[] = [];
    const emit = (method: string, url: string) => {
      const response = { url: () => url, ok: () => true, status: () => 200, text: async () => "", request: () => ({ method: () => method }) };
      for (const w of waiting.splice(0)) (w.match(response) ? w.done(response) : waiting.push(w));
    };
    const locator = (click: () => void = () => {}): any => ({
      click: async () => { click(); }, waitFor: async () => {}, fill: async () => {}, first: () => locator(click), last: () => locator(click),
      filter: () => locator(click), locator: () => locator(), getByRole: () => locator(() => {
        Object.assign(state, { version: state.version + 1, draft: false });
        emit("PUT", base + id);
      }),
    });
    const editor = {
      evaluate: async (fn: (a: unknown) => unknown, arg: unknown) => fn(arg), close: vi.fn(), waitForLoadState: async () => {},
      waitForResponse: (match: (r: unknown) => boolean) => new Promise(done => waiting.push({ match, done })),
      goto: async () => emit("POST", base + id + "/lock"),
      keyboard: { press: async (key: string) => {
        if (!focused) return;
        if (key === "Space") text += " ";
        if (key === "Backspace") text = text.slice(0, -1);
      } },
      locator: (selector: string) => locator(() => { if (selector === ".view-lines") focused = true; }),
      getByText: (value: string) => locator(() => { if (value === "arrow_left") emit("DELETE", base + id + "/lock"); }),
      getByRole: (_r: string, { name }: { name: unknown }) => locator(() => {
        focused = false;
        if (name === "Сохранить") {
          Object.assign(state, { draft: true, scripts: text, process: { a: {} } }, extra);
          emit("PUT", base + id);
        } else if (String(name).includes("Проверить")) emit("PUT", base + "validate");
      }),
    };
    vi.mocked(getPage).mockResolvedValue({ ...editor, context: () => ({ newPage: async () => editor }) } as never);
  }

  it("rebuilds without changing the text and tolerates defaults rewritten by the Designer", async () => {
    const state = { version: 3, draft: false, scripts: source };
    backend(state, "compiled");
    designer(state);
    const { digest } = (await call("get_process_draft", { id })).json;
    const result = await call("rebuild_process", { id, expectedVersion: 3, expectedDigest: digest, comment: "x" });
    expect(result.json).toMatchObject({ rebuilt: true, previousVersion: 3, version: 4, runtime: { status: "ok" } });
    expect(state).toMatchObject({ version: 4, draft: false, scripts: source });
  });

  it.each([
    ["an existing draft", { draft: true }, {}, "уже есть черновик", 3],
    ["mixed line endings", { scripts: source + "a\r\nb\n" }, {}, "переводы строк", 3],
    ["a change outside the script", {}, { settings: { logged: true } }, "не только скрипт", 3],
  ])("does not publish over %s", async (_n, over, extra, message, version) => {
    const state = { version: 3, draft: false, scripts: source, ...over };
    backend(state, "compiled");
    designer(state, extra);
    const { digest } = (await call("get_process_draft", { id })).json;
    const result = await call("rebuild_process", { id, expectedVersion: 3, expectedDigest: digest, comment: "x" });
    expect(result.error).toBe(true);
    expect(result.text).toContain(message);
    expect(state.version).toBe(version);
  });

  it("fails loudly when the published version has functions and empty code", async () => {
    const state = { version: 3, draft: true, scripts: source };
    backend(state, "");
    designer(state);
    const { digest } = (await call("get_process_draft", { id })).json;
    const result = await call("publish_process_draft", { id, expectedVersion: 3, expectedDigest: digest, comment: "x" });
    expect(result.error).toBe(true);
    expect(result.text).toContain("Версия 4 опубликована, но собранный код процесса пуст");
  });
});
