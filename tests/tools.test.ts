import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleGetAppItems, handleCreateItem } from "../src/tools/app-items.js";
import { handleGetTasks } from "../src/tools/tasks.js";
import { handleGetProcesses, handleStartProcess } from "../src/tools/processes.js";
import { handleGetUsers, handleGetUserById } from "../src/tools/users.js";
import { handleGetComments, handleAddComment } from "../src/tools/comments.js";

describe("tools", () => {
  beforeEach(() => {
    process.env.ELMA365_DOMAIN = "testdomain";
    process.env.ELMA365_TOKEN = "test-token";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mockFetch = (data: unknown) =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(data), { status: 200 }),
    );

  describe("app-items", () => {
    it("get_app_items returns JSON string", async () => {
      mockFetch({ result: [{ __id: "1", __name: "Item 1" }] });
      const result = await handleGetAppItems({ namespace: "deals", code: "crm" });
      const parsed = JSON.parse(result);
      expect(parsed.result).toHaveLength(1);
      expect(parsed.result[0].__name).toBe("Item 1");
    });

    it.each([{}, { from: 0 }, { size: 1 }, { from: 25, size: 10 }])(
      "get_app_items sends pagination in the public API's single JSON query parameter: %j", async (page) => {
        const spy = mockFetch({ result: [] });
        await handleGetAppItems({ namespace: "catalog", code: "dictionary", ...page });
        const [url, options] = spy.mock.calls[0];
        expect(options?.method).toBe("GET");
        const params = new URL(String(url)).searchParams;
        expect([...params.keys()]).toEqual(["query"]);
        expect(JSON.parse(params.get("query")!)).toEqual(page);
      },
    );

    it("create_item sends data", async () => {
      const spy = mockFetch({ __id: "new-id" });
      const result = await handleCreateItem({ namespace: "hr", code: "candidates", data: { name: "John" } });
      expect(JSON.parse(result).__id).toBe("new-id");
      expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({ context: { name: "John" } });
    });

    it("create_item keeps an explicit context wrapper", async () => {
      const spy = mockFetch({ __id: "new-id" });
      await handleCreateItem({ namespace: "hr", code: "candidates", data: { context: { name: "John" } } });
      expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({ context: { name: "John" } });
    });

    it("create_item returns the card when every sent field was stored", async () => {
      const item = { __id: "new-id", name: "John", count: 0, kind: { code: "a", name: "A" }, flag: null, note: null, extra: null };
      mockFetch({ success: true, item });
      const data = { name: "John", count: 0, kind: { code: "a" }, flag: false, note: "", list: [], nothing: null };
      expect(JSON.parse(await handleCreateItem({ namespace: "hr", code: "candidates", data })).item).toEqual(item);
    });

    it.each([false, true])("create_item names lost fields and the created id, and sends once (wrapped: %s)", async (wrapped) => {
      const spy = mockFetch({ success: true, item: { __id: "new-id", name: "John", phone: null, tags: [], flag: false } });
      const data = { name: "John", phone: "1", tags: ["a"], flag: true, typo: "x" };
      await expect(handleCreateItem({ namespace: "hr", code: "candidates", data: wrapped ? { context: data } : data }))
        .rejects.toThrow(/id new-id.*не записались: phone, tags, flag, typo\./);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("create_item says that the check was not done when ELMA returns no card", async () => {
      mockFetch({ success: true });
      expect(JSON.parse(await handleCreateItem({ namespace: "hr", code: "candidates", data: { name: "John" } })).fieldCheck)
        .toContain("не выполнена");
    });
  });

  describe("tasks", () => {
    it("get_tasks returns task list", async () => {
      mockFetch({ result: [{ id: "t1", subject: "Task 1" }] });
      const result = await handleGetTasks({});
      expect(JSON.parse(result).result[0].subject).toBe("Task 1");
    });

    it("get_tasks with pagination", async () => {
      const spy = mockFetch({ result: [] });
      await handleGetTasks({ from: 10, size: 5 });
      const [url, options] = spy.mock.calls[0];
      expect(new URL(String(url)).pathname).toBe("/pub/v1/tasks/list");
      expect(options?.method).toBe("POST");
      expect(JSON.parse(String(options?.body))).toEqual({ from: 10, size: 5 });
    });
  });

  describe("processes", () => {
    it("get_processes returns list", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        Response.json({ success: true, result: { result: [{ code: "approval" }], total: 1 } }));
      const result = await handleGetProcesses({ namespace: "sales" });
      expect(JSON.parse(result)).toEqual({ total: 1, processes: [{ code: "approval" }] });
      await handleGetProcesses({ namespace: "sales", appCode: "orders" });
      expect(spy.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/pub/v1/scheme/namespaces/sales/processes", "/pub/v1/scheme/namespaces/sales/apps/orders/processes"]);
      expect(spy.mock.calls[0][1]?.method).toBe("GET");
    });

    it("start_process sends code and context", async () => {
      const instanceId = "80000000-0000-4000-8000-000000000001";
      const spy = mockFetch({ success: true, context: { __id: instanceId, __state: "exec" } });
      const result = await handleStartProcess({ namespace: "sales.orders", code: "approval", context: { amount: 5000 } });
      expect(JSON.parse(result).instanceId).toBe(instanceId);
      expect(new URL(String(spy.mock.calls[0][0])).pathname).toBe("/pub/v1/bpm/template/sales.orders/approval/run");
      expect(spy.mock.calls[0][1]?.method).toBe("POST");
      expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({ context: { amount: 5000 } });
    });

    it("start_process reports an accepted start without an id and never repeats it", async () => {
      const spy = mockFetch({ success: true, context: {} });
      await expect(handleStartProcess({ namespace: "sales", code: "approval" })).rejects.toThrow("Не запускайте повторно");
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("users", () => {
    it("get_users returns user list", async () => {
      mockFetch({ result: [{ __id: "u1", __name: "Ivan" }] });
      const result = await handleGetUsers({});
      expect(JSON.parse(result).result[0].__name).toBe("Ivan");
    });

    it("get_user_by_id fetches single user", async () => {
      const spy = mockFetch({ __id: "u1", __name: "Ivan", email: "ivan@test.ru" });
      const result = await handleGetUserById({ id: "u1" });
      expect(JSON.parse(result).email).toBe("ivan@test.ru");
      expect(String(spy.mock.calls[0][0])).toContain("user/u1");
    });
  });

  describe("comments", () => {
    it("get_comments returns comment list", async () => {
      const spy = mockFetch({ result: [{ id: "c1", body: "Hello" }], total: 1, success: true });
      const result = await handleGetComments({ namespace: "deals", code: "crm", itemId: "item-1" });
      expect(JSON.parse(result).result[0].body).toBe("Hello");
      const [url, options] = spy.mock.calls[0];
      expect(new URL(String(url)).pathname).toBe("/pub/v1/feed/deals/crm/item-1/message/list");
      expect(options?.method).toBe("POST");
      expect(JSON.parse(String(options?.body))).toEqual({ from: 0, size: 50 });
    });

    it("add_comment sends text", async () => {
      const spy = mockFetch({ messageId: "c2", success: true });
      const result = await handleAddComment({ namespace: "hr", code: "emp", itemId: "e1", text: "Note" });
      expect(JSON.parse(result).messageId).toBe("c2");
      const [url, options] = spy.mock.calls[0];
      expect(new URL(String(url)).pathname).toBe("/pub/v1/feed/hr/emp/e1/message");
      expect(JSON.parse(String(options?.body))).toEqual({ body: "Note" });
    });
  });
});
