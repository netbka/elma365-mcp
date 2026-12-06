import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTaskActions } from "../src/tools/tasks.js";
import { registerItemActions } from "../src/tools/app-items.js";
import { registerMenuTools } from "../src/tools/menu.js";
import { registerProcessDesigner } from "../src/tools/process-designer.js";
import { getPage } from "../src/designer/session.js";

vi.mock("../src/designer/session.js", () => ({ getPage: vi.fn(), designerBaseUrl: () => "https://example.invalid" }));

const id = "80000000-0000-4000-8000-000000000001";
const instanceId = "80000000-0000-4000-8000-000000000002";
const exitId = "80000000-0000-4000-8000-000000000003";
const addr = { namespace: "sales", code: "orders", id };
const client = () => new Client({ name: "test", version: "1" });
let c: Client;
let server: McpServer;
const call = (name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
beforeEach(async () => {
  vi.stubEnv("ELMA365_DOMAIN", "example.invalid");
  vi.stubEnv("ELMA365_TOKEN", "test");
  c = client();
  server = new McpServer({ name: "test", version: "1" });
  registerItemActions(server);
  registerTaskActions(server);
  registerMenuTools(server);
  registerProcessDesigner(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await c.connect(ct);
});
afterEach(async () => {
  await c.close();
  await server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("public API actions", () => {
  it.each([
    ["update_item", { ...addr, data: { count: 0, notes: null } }, `app/sales/orders/${id}/update`, { context: { count: 0, notes: null } }],
    ["set_item_status", { ...addr, statusCode: "done" }, `app/sales/orders/${id}/set-status`, { status: { code: "done" } }],
    ["reassign_task", { id, instanceId, userId: exitId, comment: "handover" }, `tasks/${id}/reassign`, { instanceId, userId: exitId, comment: "handover" }],
  ] as const)("sends %s once with the documented body", async (name, args, path, body) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true }));
    expect((await call(name, args)).isError).toBeFalsy();
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://example.invalid/pub/v1/" + path,
      expect.objectContaining({ method: "POST", body: JSON.stringify(body) }));
  });

  it.each([["ordinary", exitId, true], ["approval_list_process", exitId, false], ["ordinary", id, false],
    [undefined, exitId, false]])("checks template %s and exit %s", async (code, chosen, allowed) => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ data: { __id: id, instance: { __id: instanceId } } }))
      .mockResolvedValueOnce(Response.json({ data: { __id: instanceId, __template: { code } } }))
      .mockResolvedValueOnce(Response.json({ data: { exits: [{ id: exitId }] } }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    const result = await call("submit_task", { id, instanceId, exitId: chosen, context: { memo: "done" } });
    expect(!!result.isError).toBe(!allowed);
    const writes = fetch.mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(writes).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(writes[0][0]).toBe(`https://example.invalid/pub/v1/tasks/${id}/submit`);
      expect(JSON.parse(String(writes[0][1]?.body))).toEqual({ instanceId, exitId, context: { memo: "done" } });
    }
  });

  it.each([503, 429, 200])("returns an MCP error without replaying a failed mutation (%s)", async status => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: false, error: "failed" }, { status }));
    expect((await call("set_item_status", { ...addr, statusCode: "x" })).isError).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

const evaluate = async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg);
it("updates and re-reads the icon of the exact page, preserving its other properties", async () => {
  vi.mocked(getPage).mockResolvedValue({ evaluate } as never);
  const original = { __id: id, icon: "flag", data: { layout: 1 } };
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(original))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ ...original, icon: "exchange" }));
  expect((await call("set_menu_icon", { ...addr, expectedIcon: "flag", icon: "exchange" })).isError).toBeFalsy();
  expect(fetch.mock.calls[1][0]).toBe("https://example.invalid/api/pages/" + id);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ ...original, icon: "exchange" });
  fetch.mockResolvedValueOnce(Response.json(original));
  expect((await call("set_menu_icon", { ...addr, expectedIcon: "folder", icon: "exchange" })).isError).toBe(true);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
});

describe("process publication", () => {
  it.each(["publish", "compile-error", "stale-digest", "locked", "published-mismatch"])("%s", async scenario => {
    const origin = "https://example.invalid";
    const path = "/api/bpm/templates/" + id;
    const data = { __id: id, draft: true, version: 3, process: {}, context: [], scripts: "code", settings: {}, forms: [] };
    let confirmations = 0;
    const editor = {
      evaluate, goto: vi.fn(), close: vi.fn(),
      getByRole: () => ({ click: vi.fn() }), getByText: () => ({ first: () => ({ click: vi.fn() }) }),
      locator: () => ({ filter: () => ({ last: () => ({
        locator: () => ({ first: () => ({ fill: vi.fn() }) }),
        getByRole: () => ({ click: () => { confirmations++; } }),
      }) }) }),
      waitForResponse: vi.fn(),
    };
    const sent = (method: string, endpoint: string, body = {}) => ({
      ok: () => true, status: () => 200, text: () => JSON.stringify(body),
      url: () => origin + endpoint, request: () => ({ method: () => method }),
    });
    const responses = [
      sent("POST", path + "/lock"),
      sent("PUT", "/api/bpm/templates/validate", scenario === "compile-error" ? { errors: [{ level: "error" }] } : {}),
      ...(scenario === "compile-error" ? [] : [sent("PUT", path)]), sent("DELETE", path + "/lock"),
    ];
    editor.waitForResponse.mockImplementation(predicate => {
      const next = responses.shift();
      expect(predicate(next)).toBe(true);
      return next;
    });
    vi.mocked(getPage).mockResolvedValue({ evaluate, context: () => ({ newPage: () => editor }) } as never);
    vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === path + "/lock") return new Response(null, { status: scenario === "locked" ? 200 : 404 });
      if (pathname.includes("/public/")) return Response.json({ ...data, version: 4, scripts: scenario === "published-mismatch" ? "" : data.scripts });
      return Response.json(confirmations ? { ...data, version: 4, draft: false } : data);
    });
    const read = await call("get_process_draft", { id });
    const { digest } = JSON.parse((read.content as { text: string }[])[0].text);
    const result = await call("publish_process_draft", { id, expectedVersion: 3,
      expectedDigest: scenario === "stale-digest" ? "0".repeat(64) : digest, comment: "release" });
    expect(!!result.isError).toBe(scenario !== "publish");
    expect(confirmations).toBe(["publish", "published-mismatch"].includes(scenario) ? 1 : 0);
    expect(editor.close).toHaveBeenCalledTimes(["locked", "stale-digest"].includes(scenario) ? 0 : 1);
  });
});
