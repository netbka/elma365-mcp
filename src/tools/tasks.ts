import { z } from "zod";
import { elmaRequest } from "../client.js";
import { textReply } from "../designer/api.js";
import { activeSubstitutions } from "./substitutions.js";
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

const performersData = z.object({ data: z.object({
  __id: uuid, instance: z.object({ __id: uuid }), performers: z.array(z.string()).nullish().transform(v => v ?? []),
}) });

async function performersOf(id: string, instanceId: string): Promise<string[]> {
  const task = performersData.safeParse(await elmaRequest("GET", `tasks/${id}/get`));
  if (!task.success || task.data.data.__id !== id || task.data.data.instance.__id !== instanceId) {
    throw new Error("Не подтверждена связь задачи с указанным экземпляром процесса.");
  }
  return task.data.data.performers;
}

interface ReassignArgs {
  id: string; instanceId: string; userId: string; comment?: string; expectedPerformerId?: string; allowAbsent: boolean;
}

async function reassign({ id, instanceId, userId, comment, expectedPerformerId, allowAbsent }: ReassignArgs) {
  let substitutions: Awaited<ReturnType<typeof activeSubstitutions>> = [];
  let substitutionCheck = "ok";
  if (process.env.ELMA365_DESIGNER_EMAIL && process.env.ELMA365_DESIGNER_PASSWORD) {
    try {
      substitutions = await activeSubstitutions(userId);
    } catch (error) {
      substitutionCheck = `не выполнена: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else {
    substitutionCheck = "не выполнена: не заданы ELMA365_DESIGNER_EMAIL и ELMA365_DESIGNER_PASSWORD";
  }
  if (!allowAbsent && substitutions.length) {
    return textReply({
      reassigned: false, substitutions,
      reason: (substitutions.some(s => s.redirectsTasks) ? "Сотрудник отсутствует, задачу получит заместитель."
        : "Сотрудник отсутствует, заместитель назначен, но задача останется у самого сотрудника.")
        + " Чтобы всё равно передать, вызовите команду с allowAbsent: true.",
    }, true);
  }
  // Read last, right before the write: the browser session above can take several seconds.
  const before = await performersOf(id, instanceId);
  if (expectedPerformerId && !before.includes(expectedPerformerId)) {
    throw new Error(`Задачу уже передали: текущий исполнитель ${before.join(", ") || "не назначен"}.`);
  }
  await elmaRequest("POST", `tasks/${id}/reassign`, { instanceId, userId, comment });
  let actual: string[] | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 500));
    actual = await performersOf(id, instanceId).catch(() => null);
    if (actual?.includes(userId) || (actual?.length && actual.join() !== before.join())) break;
  }
  if (!actual) throw new Error("Передача отправлена, но задачу не удалось перечитать. Проверьте исполнителя через get_task перед повтором.");
  const unchanged = !actual.includes(userId) && actual.join() === before.join();
  return textReply({
    reassigned: !unchanged, requestedUserId: userId, previousPerformers: before, actualPerformers: actual,
    differsFromRequested: actual.length !== 1 || actual[0] !== userId, substitutions, substitutionCheck,
    ...(unchanged ? { reason: "ELMA приняла передачу, но исполнитель не изменился. Перечитайте задачу перед повтором." } : {}),
  }, unchanged);
}

export function registerTaskActions(server: McpServer) {
  server.tool("get_task", "Прочитать задачу и идентификатор её экземпляра процесса.", taskId,
    async ({ id }) => taskReply(await elmaRequest("GET", `tasks/${id}/get`)));
  server.tool("get_task_exits", "Получить выходы задачи с идентификаторами и названиями.", taskId,
    async ({ id }) => taskReply(await elmaRequest("GET", `tasks/${id}/exits`)));
  server.tool("reassign_task", "Переназначить задачу. Если сотрудник отсутствует, команда останавливается и показывает период и заместителя. После передачи возвращает фактического исполнителя.", {
    ...taskInstance, userId: uuid.describe("UUID нового исполнителя"), comment: z.string().optional(),
    expectedPerformerId: uuid.optional().describe("UUID текущего исполнителя. Если задача уже у другого, команда останавливается"),
    allowAbsent: z.boolean().default(false).describe("Передать задачу, даже если сотрудник отсутствует"),
  }, async args => reassign(args));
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
