import { z } from "zod";
import { elmaRequest } from "../client.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const getTasksSchema = z.object({
  from: z.number().optional().describe("Смещение для пагинации (по умолчанию 0)"),
  size: z.number().optional().describe("Количество задач (по умолчанию 50)"),
});

export async function handleGetTasks(params: z.infer<typeof getTasksSchema>): Promise<string> {
  const result = await elmaRequest("POST", "tasks/list", params);
  return JSON.stringify(result, null, 2);
}

const uuid = z.string().uuid();
const taskId = { id: uuid.describe("UUID задачи") };
const taskInstance = { ...taskId, instanceId: uuid.describe("UUID экземпляра процесса этой задачи") };
const taskData = z.object({ data: z.object({ __id: uuid, instance: z.object({ __id: uuid }) }) });
const instanceData = z.object({ data: z.object({
  __id: uuid, __template: z.object({ code: z.string().trim().min(1) }),
}) });
const exit = z.union([z.object({ id: uuid }), z.object({ __id: uuid }).transform(e => ({ id: e.__id }))]);
const exitList = z.object({ data: z.union([z.array(exit), z.object({ exits: z.array(exit) }).transform(v => v.exits)]) });

function taskReply(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function registerTaskActions(server: McpServer) {
  server.tool("get_task", "Прочитать задачу и идентификатор её экземпляра процесса.", taskId,
    async ({ id }) => taskReply(await elmaRequest("GET", `tasks/${id}/get`)));
  server.tool("get_task_exits", "Получить выходы задачи с идентификаторами и названиями.", taskId,
    async ({ id }) => taskReply(await elmaRequest("GET", `tasks/${id}/exits`)));
  server.tool("reassign_task", "Переназначить задачу указанному пользователю.", {
    ...taskInstance, userId: uuid, comment: z.string().optional(),
  }, async ({ id, ...body }) => taskReply(await elmaRequest("POST", `tasks/${id}/reassign`, body)));
  server.tool("submit_task", "Завершить обычную задачу по явно выбранному выходу. Для листа согласования требуется штатная форма.", {
    ...taskInstance, exitId: uuid, context: z.record(z.unknown()).optional(),
  }, async ({ id, instanceId, exitId, context }) => {
    const task = taskData.safeParse(await elmaRequest("GET", `tasks/${id}/get`));
    if (!task.success || task.data.data.__id !== id || task.data.data.instance.__id !== instanceId) {
      throw new Error("Не подтверждена связь задачи с указанным экземпляром процесса.");
    }
    const instance = instanceData.safeParse(await elmaRequest("POST", `bpm/instance/${instanceId}/get`, {}));
    if (!instance.success || instance.data.data.__id !== instanceId) {
      throw new Error("Не удалось установить шаблон процесса для этой задачи.");
    }
    if (instance.data.data.__template.code === "approval_list_process") {
      throw new Error("Решение по листу согласования принимается в штатной форме задачи.");
    }
    const exits = exitList.parse(await elmaRequest("GET", `tasks/${id}/exits`)).data;
    if (!exits.some(e => e.id === exitId)) throw new Error("У задачи нет указанного выхода.");
    return taskReply(await elmaRequest("PUT", `tasks/${id}/submit`, { instanceId, exitId, context }));
  });
}
