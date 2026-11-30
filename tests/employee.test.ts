import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { employeeServer } from "../src/employee-tools.js";

const actor = "10000000-0000-4000-8000-000000000001";
const colleague = "10000000-0000-4000-8000-000000000002";
const taskId = "10000000-0000-4000-8000-000000000003";
const doc = "10000000-0000-4000-8000-000000000004";
const processId = "10000000-0000-4000-8000-000000000005";
const file = "10000000-0000-4000-8000-000000000006";
const exit = "10000000-0000-4000-8000-000000000007";
const url = "https://example.invalid";
const config = { url, userId: actor, token: "synthetic-A" };
const example = {
  __id: taskId,
  __name: "Review",
  state: "assignment",
  performers: [actor],
  __createdAt: "2026-11-25",
  instance: { __id: processId },
  __item: { id: doc, namespace: "contract_management", code: "contracts" },
  description: "private notes",
};
const catalog = "/pub/v1/app/contract_management/contracts";
type Handler = (path: string, body: any, auth: string) => unknown;
async function session(handler: Handler, settings = config) {
  const calls: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    expect(init?.redirect).toBe("error");
    const path = new URL(url.toString()).pathname;
    calls.push(path);
    const result = handler(
      path,
      init?.body ? JSON.parse(init.body.toString()) : null,
      new Headers(init?.headers).get("authorization")!,
    );
    return result instanceof Response ? result : Response.json({ success: true, ...(result as object) });
  };
  const server = employeeServer(settings, transport);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.connect(s);
  await client.connect(c);
  return {
    calls,
    list: () => client.listTools(),
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0].text;
      return r.isError ? { error: text } : JSON.parse(text);
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("employee read profile", () => {
  it("exposes only fixed personal reads, validates inputs before transport", async () => {
    const s = await session(() => {
      throw Error("unexpected");
    });
    try {
      expect((await s.list()).tools.map((t) => t.name).sort()).toEqual([
        "get_contract",
        "get_task",
        "get_task_exits",
        "get_task_process",
        "list_my_contracts",
        "list_my_tasks",
      ]);
      expect((await s.call("get_contract", { id: "not-an-id" })).error).toBeTruthy();
      expect((await s.call("list_my_tasks", { size: 51 })).error).toBeTruthy();
      expect(s.calls).toEqual([]);
    } finally {
      await s.close();
    }
  });
  it("keeps simultaneous identities separate and pages the task API with POST", async () => {
    const handler: Handler = (path, b, auth) => {
      expect(path).toBe("/pub/v1/tasks/list/income");
      expect(b).toEqual({ closed: false, from: 3, size: 1 });
      return {
        result: {
          result: [{ ...example, performers: [auth === "Bearer synthetic-A" ? actor : colleague] }],
          total: 5,
        },
      };
    };
    const a = await session(handler),
      b = await session(handler, { url, userId: colleague, token: "synthetic-B" });
    try {
      const [x, y] = await Promise.all([
        a.call("list_my_tasks", { from: 3, size: 1 }),
        b.call("list_my_tasks", { from: 3, size: 1 }),
      ]);
      expect(x.nextFrom).toBe(4);
      expect(x.items[0]).toMatchObject({
        id: taskId,
        contractId: doc,
        instanceId: processId,
        performers: [actor],
      });
      expect(y.items[0].performers).toEqual([colleague]);
      expect(JSON.stringify(x)).not.toContain("private notes");
    } finally {
      await a.close();
      await b.close();
    }
  });
  it("restricts creator/responsible and exact contract-number filters and detects an ignored filter", async () => {
    let owner = actor;
    const s = await session((path, b) => {
      expect(path).toBe(catalog + "/list");
      expect(b.filter).toEqual({
        and: [
          { or: [{ tf: { __createdBy: actor } }, { tf: { responsible: actor } }] },
          { eq: [{ field: "contract_number" }, { const: "D-10" }] },
        ],
      });
      return { result: { result: [{ __id: doc, contract_number: "D-10", responsible: [owner] }], total: 1 } };
    });
    try {
      expect((await s.call("list_my_contracts", { number: "D-10" })).items[0].id).toBe(doc);
      owner = colleague;
      expect(await s.call("list_my_contracts", { number: "D-10" })).toEqual({ error: "ELMA_ACCESS_DENIED" });
    } finally {
      await s.close();
    }
  });
  it("filters the whole personal catalog by approval and a half-open range before pagination", async () => {
    const from = "2026-11-01T00:00:00.000Z", before = "2026-11-08T00:00:00.000Z";
    const item = { __id: doc, responsible: [actor], __status: { status: 2 }, __updatedAt: from };
    const s = await session((path, body) => {
      expect(path).toBe(catalog + "/list");
      expect(body.statusCode).toEqual(["under_approval"]);
      expect(body.filter.and).toEqual([
        { or: [{ tf: { __createdBy: actor } }, { tf: { responsible: actor } }] },
        { gte: [{ field: "__updatedAt" }, { const: from }] },
        { lt: [{ field: "__updatedAt" }, { const: before }] },
      ]);
      expect(body.sortExpressions.at(-1)).toEqual({ field: "__id", ascending: true });
      return { result: { result: [item], total: 8 } };
    });
    const args = { from: 7, size: 1, underApproval: true, updated: { from, before } };
    try {
      const page = await s.call("list_my_contracts", args);
      expect(page.total).toBe(8);
      expect(page.nextFrom).toBeNull();
      expect(page.items[0].status).toBe("На согласовании");
      item.__status.status = 3;
      expect(await s.call("list_my_contracts", args)).toEqual({ error: "ELMA_RESPONSE_INVALID" });
      item.__status.status = 2;
      item.__updatedAt = before;
      expect(await s.call("list_my_contracts", args)).toEqual({ error: "ELMA_RESPONSE_INVALID" });
      item.__updatedAt = "";
      expect(await s.call("list_my_contracts", args)).toEqual({ error: "ELMA_RESPONSE_INVALID" });
      expect((await s.call("list_my_contracts", { updated: { from: before, before: from } })).error).toBeTruthy();
      expect(s.calls).toHaveLength(4);
    } finally {
      await s.close();
    }
  });
  it("returns the attached file version, latest dated decision and names limited to active performers", async () => {
    let deniedFile = false;
    const s = await session((path, b) => {
      if (path === catalog + "/" + doc + "/get")
        return {
          item: {
            __id: doc,
            __version: 99,
            __createdBy: actor,
            __file: [exit],
            contract_file: [file],
            additional_documents: [processId, taskId, processId],
            __status: { status: 3, code: "under_revision" },
            approval_table: {
              rows: [
                { resolution: "Later", date: "2026-11-25" },
                { resolution: "Earlier", date: "2026-11-23" },
                { resolution: "Undated" },
              ],
            },
            __tasks: [example, { ...example, state: "closed", performers: [colleague] }],
          },
        };
      if (path === "/pub/v1/disk/file/" + file)
        return deniedFile ? new Response(null, { status: 403 }) : { file: { __id: file, version: 3 } };
      if (path === "/pub/v1/disk/file/" + processId) return { file: { __id: processId, __name: "Приложение", version: 2 } };
      if (path === "/pub/v1/disk/file/" + taskId) return new Response(null, { status: 403 });
      if (path === catalog + "/settings/status") return { statusItems: [{ id: 3, code: "under_revision", name: "На доработке" }] };
      expect(path).toBe("/pub/v1/user/list");
      expect(b.ids).toEqual([actor]);
      return {
        result: {
          result: [{ __id: actor, fullname: { firstname: "Test", lastname: "Actor" }, email: "hidden" }],
        },
      };
    });
    try {
      const x = await s.call("get_contract", { id: doc });
      expect(x.version).toBe("3");
      expect(x.status).toBe("На доработке");
      expect(x.attachments).toEqual({ total: 2, items: [{ name: "Приложение", version: "2" }] });
      expect(s.calls).not.toContain("/pub/v1/disk/file/" + exit);
      expect(x.tasks).toHaveLength(1);
      expect(x.lastDecision).toEqual({ date: "2026-11-25", resolution: "Later" });
      expect(x.tasks[0].performerNames).toEqual({ [actor]: "Test Actor" });
      expect(JSON.stringify(x)).not.toContain("hidden");
      deniedFile = true;
      expect((await s.call("get_contract", { id: doc })).version).toBeNull();
    } finally {
      await s.close();
    }
  });
  it("does not resolve system files, or files on an inaccessible card", async () => {
    let owner = actor;
    const s = await session(path => {
      expect(path).toBe(catalog + "/" + doc + "/get");
      return { item: { __id: doc, __createdBy: owner, __file: [file],
        ...(owner === colleague ? { contract_file: [file], additional_documents: [processId] } : {}) } };
    });
    try {
      expect((await s.call("get_contract", { id: doc })).version).toBeNull();
      owner = colleague;
      expect((await s.call("get_contract", { id: doc })).error).toBe("ELMA_ACCESS_DENIED");
      expect(s.calls).toEqual([catalog + "/" + doc + "/get", catalog + "/" + doc + "/get"]);
    } finally { await s.close(); }
  });
  it("rechecks assignment before task exits or process detail", async () => {
    let current = actor;
    const s = await session((path) => {
      if (path.endsWith("/exits"))
        return { data: { id: "template-step", exits: [{ id: exit, name: "Return", context: { secret: true } }] } };
      if (path.includes("/bpm/instance/"))
        return { data: { __id: processId, __state: "active", __name: "Process" } };
      return { data: { ...example, performers: [current] } };
    });
    try {
      expect((await s.call("get_task_exits", { id: taskId })).items).toEqual([{ id: exit, name: "Return" }]);
      expect((await s.call("get_task_process", { id: taskId })).instance.id).toBe(processId);
      current = colleague;
      expect(await s.call("get_task_exits", { id: taskId })).toEqual({ error: "ELMA_ACCESS_DENIED" });
      expect(s.calls.filter((x) => x.endsWith("/exits"))).toHaveLength(1);
    } finally {
      await s.close();
    }
  });
  it("distinguishes empty results, malformed pages, denial and upstream failures without raw details", async () => {
    let result: unknown = { result: { total: 0, result: [] } };
    const s = await session(() => result);
    try {
      expect(await s.call("list_my_tasks")).toEqual({ items: [], total: 0, nextFrom: null });
      result = { result: { result: [] } };
      expect(await s.call("list_my_tasks")).toEqual({ error: "ELMA_RESPONSE_INVALID" });
      result = { success: false, error: "secret private detail" };
      expect(await s.call("list_my_tasks")).toEqual({ error: "ELMA_READ_REFUSED" });
      result = new Response("sensitive", { status: 401 });
      expect(await s.call("get_task", { id: taskId })).toEqual({ error: "ELMA_HTTP_401" });
    } finally {
      await s.close();
    }
  });
  it("refuses non-HTTPS, embedded credentials, path and unsigned identity", () => {
    const never = vi.fn();
    for (const bad of [
      "http://example.invalid",
      "https://user:pass@example.invalid",
      "https://example.invalid/path",
      "https://example.invalid?next=data",
    ])
      expect(() => employeeServer({ ...config, url: bad }, never)).toThrow("ELMA_EMPLOYEE_CONFIG_INVALID");
    expect(() => employeeServer({ ...config, userId: "unverified" }, never)).toThrow(
      "ELMA_EMPLOYEE_CONFIG_INVALID",
    );
    expect(never).not.toHaveBeenCalled();
  });
});
