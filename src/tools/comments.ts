import { z } from "zod";
import { elmaRequest } from "../client.js";

// ELMA keeps card comments as messages of the card's activity feed.
const feedPath = (item: { namespace: string; code: string; itemId: string }) =>
  `feed/${encodeURIComponent(item.namespace)}/${encodeURIComponent(item.code)}/${encodeURIComponent(item.itemId)}/message`;

export const getCommentsSchema = z.object({
  namespace: z.string().describe("Пространство имён приложения"),
  code: z.string().describe("Код приложения"),
  itemId: z.string().describe("ID элемента, к которому привязаны комментарии"),
  from: z.number().optional().describe("Смещение для пагинации (по умолчанию 0)"),
  size: z.number().optional().describe("Количество комментариев (по умолчанию 50)"),
});

export async function handleGetComments(params: z.infer<typeof getCommentsSchema>): Promise<string> {
  const result = await elmaRequest("POST", `${feedPath(params)}/list`, { from: params.from ?? 0, size: params.size ?? 50 });
  return JSON.stringify(result, null, 2);
}

export const addCommentSchema = z.object({
  namespace: z.string().describe("Пространство имён приложения"),
  code: z.string().describe("Код приложения"),
  itemId: z.string().describe("ID элемента"),
  text: z.string().describe("Текст комментария"),
});

export async function handleAddComment(params: z.infer<typeof addCommentSchema>): Promise<string> {
  const result = await elmaRequest("POST", feedPath(params), { body: params.text });
  return JSON.stringify(result, null, 2);
}
