import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import { z } from "zod";
import { elmaRequest } from "../client.js";
import { codeSegment, sessionGet, textReply } from "../designer/api.js";
import { getPage } from "../designer/session.js";

const PAGE = 100;
const MAX_INSTANCES = 1000;
const FINISHED = new Set(["done", "cancel", "closed", "terminated", "interrupted"]);
const CLOSED_TASK = new Set(["closed", "cancel", "completed"]);

const rawInstance = z.object({
  __id: z.string(), __name: z.string().nullish(), __state: z.string(),
  __template: z.object({ namespace: z.string(), code: z.string(), name: z.string().nullish(), version: z.number().nullish() }),
  __item: z.object({ id: z.string(), code: z.string(), namespace: z.string() }).nullish(),
  __parent: z.object({ id: z.string() }).nullish(),
  __createdAt: z.string().nullish(), __createdBy: z.string().nullish(),
  __tasks: z.record(z.object({
    __id: z.string(), __name: z.string().nullish(), state: z.string(), performers: z.array(z.string()).nullish(),
  })).nullish(),
});

function summary(value: unknown) {
  const v = rawInstance.parse(value);
  return {
    id: v.__id, name: v.__name, state: v.__state, finished: FINISHED.has(v.__state),
    process: { namespace: v.__template.namespace, code: v.__template.code, name: v.__template.name, version: v.__template.version },
    item: v.__item ?? null, parentId: v.__parent?.id ?? null,
    createdAt: v.__createdAt, createdBy: v.__createdBy,
    openTasks: Object.values(v.__tasks ?? {}).filter(t => !CLOSED_TASK.has(t.state))
      .map(t => ({ id: t.__id, name: t.__name, state: t.state, performers: t.performers ?? [] })),
  };
}
type Instance = ReturnType<typeof summary>;

// The documented bpm/instance/bytarget/list answers with an empty list for instances started from an app item,
// so the lookup uses the same history filter as the ELMA web client.
async function history(page: Page, field: string, value: string): Promise<Instance[]> {
  const q = encodeURIComponent(JSON.stringify({ eq: [{ field }, { const: value }] }));
  const found = new Map<string, Instance>();
  for (let from = 0; ; from += PAGE) {
    const body = await sessionGet(page, `/api/bpm/instances/history?from=${from}&size=${PAGE}&q=${q}`, "Список запусков");
    const rows: unknown[] = body.result ?? [];
    for (const row of rows) {
      const instance = summary(row);
      found.set(instance.id, instance);
    }
    if (rows.length < PAGE) return [...found.values()];
    if (found.size >= MAX_INSTANCES) throw new Error(`Запусков больше ${MAX_INSTANCES}: список был бы неполным.`);
  }
}

async function readInstance(page: Page, id: string): Promise<Instance> {
  const instance = summary(await sessionGet(page, `/api/bpm/instances/history/${id}`, "Экземпляр процесса"));
  if (instance.id !== id) throw new Error("ELMA вернула другой экземпляр процесса.");
  return instance;
}

/** All nested instances, including those that carry no reference to the item. */
async function descendants(page: Page, roots: string[]): Promise<Instance[]> {
  const found = new Map<string, Instance>();
  let level = roots;
  while (level.length) {
    const next: string[] = [];
    // One request at a time: ELMA's process service has crashed on parallel template reads.
    for (const id of level) {
      for (const child of await history(page, "__parent,id", id)) {
        if (found.has(child.id) || roots.includes(child.id)) continue;
        found.set(child.id, child);
        next.push(child.id);
      }
    }
    if (found.size >= MAX_INSTANCES) throw new Error(`Вложенных запусков больше ${MAX_INSTANCES}: список был бы неполным.`);
    level = next;
  }
  return [...found.values()];
}

const byStart = (a: Instance, b: Instance) => String(a.createdAt).localeCompare(String(b.createdAt));

const listArgs = {
  namespace: codeSegment.describe("Раздел приложения"), code: codeSegment.describe("Код приложения"),
  itemId: z.string().uuid().describe("UUID элемента приложения"),
  processCode: codeSegment.optional().describe("Показать запуски только этого процесса"),
  onlyRunning: z.boolean().default(false).describe("Скрыть завершённые и прерванные запуски"),
};

async function itemInstances(page: Page, item: { id: string; namespace: string; code: string }) {
  return (await history(page, "__item,id", item.id))
    .filter(i => i.item?.id === item.id && i.item.namespace === item.namespace && i.item.code === item.code);
}

const interruptArgs = {
  instanceId: z.string().uuid().describe("UUID экземпляра из list_process_instances"),
  comment: z.string().trim().min(1).describe("Причина прерывания, сохраняется в ELMA"),
  confirm: z.boolean().default(false).describe("false — только показать, что будет прервано; true — прервать"),
  allowLastRun: z.boolean().default(false).describe("Разрешить прервать единственный работающий запуск процесса по элементу"),
};

export function registerInstanceTools(server: McpServer) {
  server.tool("list_process_instances",
    "Запуски процессов по элементу приложения: состояние, время запуска, открытые задачи и вложенные экземпляры. Требует учётную запись Конструктора.",
    listArgs, async ({ namespace, code, itemId, processCode, onlyRunning }) => {
      const page = await getPage();
      const own = (await itemInstances(page, { id: itemId, namespace, code }))
        .filter(i => !processCode || i.process.code === processCode);
      const nested = await descendants(page, own.map(i => i.id));
      const all = [...new Map([...own, ...nested].map(i => [i.id, i])).values()].sort(byStart);
      const instances = all.filter(i => !onlyRunning || !i.finished)
        .map(i => ({ ...i, nestedIds: all.filter(c => c.parentId === i.id).map(c => c.id) }));
      return textReply({ total: instances.length, instances });
    });

  server.tool("interrupt_process_instance",
    "Прервать один экземпляр процесса. Без confirm только показывает, что будет прервано. Вложенные экземпляры ELMA не прерывает: команда их перечисляет.",
    interruptArgs, async ({ instanceId, comment, confirm, allowLastRun }) => {
      const page = await getPage();
      const instance = await readInstance(page, instanceId);
      if (instance.finished) throw new Error(`Экземпляр уже завершён или прерван (состояние ${instance.state}).`);
      const siblings = instance.item ? await itemInstances(page, instance.item) : [];
      const nested = await descendants(page, [instanceId]);
      // An instance that stopped with an error does not do the job, so it never counts as the surviving run.
      const otherRunning = siblings.filter(i => i.id !== instanceId && !i.finished && i.state !== "error"
        && i.process.code === instance.process.code && i.process.namespace === instance.process.namespace);
      const lastRun = instance.state !== "error" && otherRunning.length === 0;
      const plan = {
        instance, otherRunning: otherRunning.map(i => ({ id: i.id, state: i.state, createdAt: i.createdAt })),
        isLastRunningRun: lastRun, nestedStillRunning: nested.filter(i => !i.finished),
      };
      if (!confirm) return textReply({ interrupted: false, preview: true, ...plan });
      if (lastRun && !allowLastRun) {
        return textReply({ interrupted: false, reason: "Это единственный работающий запуск процесса. Чтобы прервать его, передайте allowLastRun: true.", ...plan }, true);
      }
      let failure: unknown;
      try {
        await elmaRequest("POST", `bpm/instance/${instanceId}/interrupt`, { comment });
      } catch (error) {
        failure = error;
      }
      let after = await readInstance(page, instanceId).catch(() => null);
      for (let i = 0; !failure && !after?.finished && i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        after = await readInstance(page, instanceId).catch(() => null);
      }
      if (!after?.finished) {
        if (failure) throw failure;
        throw new Error("Прерывание отправлено, но не подтверждено. Перечитайте экземпляр перед повтором.");
      }
      return textReply({
        interrupted: true, id: instanceId, state: after.state,
        nestedStillRunning: (await descendants(page, [instanceId])).filter(i => !i.finished),
      });
    });
}
