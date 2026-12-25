import { z } from "zod";
import { elmaRequest } from "../client.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const getAppItemsSchema = z.object({
  namespace: z.string().describe("Пространство имён приложения (namespace)"),
  code: z.string().describe("Код приложения"),
  from: z.number().optional().describe("Смещение для пагинации (по умолчанию 0)"),
  size: z.number().optional().describe("Количество элементов (по умолчанию 50)"),
});

export async function handleGetAppItems(params: z.infer<typeof getAppItemsSchema>): Promise<string> {
  const query = JSON.stringify({ from: params.from, size: params.size });
  const result = await elmaRequest("GET", `app/${params.namespace}/${params.code}/list`, undefined, { query });
  return JSON.stringify(result, null, 2);
}

const isRecord = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

export const createItemSchema = z.object({
  namespace: z.string().describe("Пространство имён приложения (namespace)"),
  code: z.string().describe("Код приложения"),
  data: z.record(z.unknown()).describe("Коды полей и значения нового элемента. Обёртка context допустима, но не нужна"),
});

export async function handleCreateItem(params: z.infer<typeof createItemSchema>): Promise<string> {
  const result = await elmaRequest("POST", `app/${params.namespace}/${params.code}/create`,
    isRecord(params.data.context) ? params.data : { context: params.data });
  return JSON.stringify(result, null, 2);
}

const codeSegment = z.string().min(1).regex(/^[^/\\?#%]+$/u).refine(s => s !== "." && s !== ".." && s.trim() === s);
const itemAddress = z.object({ namespace: codeSegment, code: codeSegment, id: z.string().uuid() });

function itemPath(item: z.infer<typeof itemAddress>) {
  return `app/${encodeURIComponent(item.namespace)}/${encodeURIComponent(item.code)}/${item.id}`;
}

export function registerItemActions(server: McpServer) {
  server.tool("update_item", "Обновить указанные поля существующей карточки приложения.", {
    ...itemAddress.shape, data: z.record(z.unknown()).describe("Коды изменяемых полей и новые значения"),
  }, async ({ data, ...item }) => {
    const result = await elmaRequest("POST", itemPath(item) + "/update", { context: data });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });
  server.tool("set_item_status", "Установить статус карточки по коду статуса.", {
    ...itemAddress.shape, statusCode: z.string().min(1),
  }, async ({ statusCode, ...item }) => {
    const result = await elmaRequest("POST", itemPath(item) + "/set-status", { status: { code: statusCode } });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });
}
