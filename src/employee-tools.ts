import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const uuid = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());
const page = {
  from: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 50)
    .default(0),
  size: z.number().int().min(1).max(50).default(20),
};
const idArg = { id: uuid };
const record = z.record(z.unknown());
type Row = z.infer<typeof record>;
const config = z.object({ userId: uuid, token: z.string().min(1).regex(/^\S+$/), url: z.string().url() });
export type EmployeeConfig = z.input<typeof config>;
const catalog = "app/contract_management/contracts";
// contract_management/contracts defines under_approval as status 2 in the deployed solution.
const approvalCode = "under_approval";
const updateRange = z.object({
  from: z.string().datetime().optional(),
  before: z.string().datetime().optional(),
}).strict().refine(bounds => Boolean(bounds.from || bounds.before) &&
  !(bounds.from && bounds.before && Date.parse(bounds.from) >= Date.parse(bounds.before)));
class ElmaError extends Error {}

function invalidResponse(): never {
  throw new ElmaError("ELMA_RESPONSE_INVALID");
}

function row(value: unknown): Row {
  const parsed = record.safeParse(value);
  return parsed.success ? parsed.data : invalidResponse();
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function id(value: unknown): string | null {
  const parsed = uuid.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.map(id).filter((v): v is string => v !== null) : [];
}

function task(value: unknown) {
  const t = row(value);
  const target = record.safeParse(t.__item);
  const instance = record.safeParse(t.instance);
  const contractId =
    target.success && target.data.namespace === "contract_management" && target.data.code === "contracts"
      ? id(target.data.id)
      : null;
  return {
    id: id(t.__id ?? t.id) ?? invalidResponse(),
    name: str(t.__name ?? t.name ?? t.subject) ?? "",
    state: str(t.state ?? t.status),
    dueAt: str(t.dueDate ?? t.planEnd),
    createdAt: str(t.__createdAt ?? t.createdAt),
    performers: ids(t.performers),
    instanceId: instance.success ? id(instance.data.__id) : null,
    contractId,
  };
}

function owned(c: Row, userId: string): boolean {
  return id(c.__createdBy) === userId || ids(c.responsible).includes(userId);
}

function underApproval(status: unknown): boolean {
  const parsed = record.safeParse(status);
  if (!parsed.success) return false;
  const value = parsed.data;
  if (typeof value.code === "string") return value.code === approvalCode;
  return value.status === 2 || value.status === approvalCode;
}

function latestDecision(table: unknown): { date: string; resolution: string } | null {
  const parsed = record.safeParse(table);
  if (!parsed.success || !Array.isArray(parsed.data.rows)) return null;
  let result: { date: string; resolution: string } | null = null;
  let latest = -Infinity;
  for (const value of parsed.data.rows) {
    const r = row(value);
    const date = str(r.date);
    const resolution = str(r.resolution);
    if (date && resolution && Date.parse(date) > latest) {
      result = { date, resolution };
      latest = Date.parse(date);
    }
  }
  return result;
}

function contract(c: Row) {
  const tasks = (Array.isArray(c.__tasks) ? c.__tasks : [])
    .map(task)
    .filter((t) => t.state === "assignment" || t.state === "in_progress");
  const status = record.safeParse(c.__status);
  // The catalog's modification timestamp is independent of the attached document's version.
  return {
    id: id(c.__id) ?? invalidResponse(),
    name: str(c.__name) ?? "",
    number: str(c.contract_number),
    status: underApproval(c.__status) ? "На согласовании" : status.success ? str(status.data.status) : null,
    updatedAt: str(c.__updatedAt),
    version: null,
    lastDecision: latestDecision(c.approval_table),
    tasks,
  };
}

function pageResult<T>(envelope: Row, from: number, size: number, project: (r: Row) => T) {
  const p = row(envelope.result);
  if (
    !Array.isArray(p.result) ||
    p.result.length > size ||
    typeof p.total !== "number" ||
    !Number.isSafeInteger(p.total) ||
    p.total < 0
  )
    return invalidResponse();
  const items = p.result.map((v) => project(row(v)));
  if (!items.length && from < p.total) return invalidResponse();
  return { items, total: p.total, nextFrom: from + items.length < p.total ? from + items.length : null };
}

export function employeeServer(settings: EmployeeConfig, transport: typeof fetch = fetch): McpServer {
  const parsed = config.safeParse(settings);
  if (!parsed.success) throw new Error("ELMA_EMPLOYEE_CONFIG_INVALID");
  const { userId, token } = parsed.data;
  const base = new URL(parsed.data.url);
  if (
    base.protocol !== "https:" ||
    base.pathname !== "/" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error("ELMA_EMPLOYEE_CONFIG_INVALID");
  const server = new McpServer({ name: "elma365-employee", version: "0.3.0" });

  async function read(path: string, body?: Row) {
    const response = await transport(base.origin + "/pub/v1/" + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new ElmaError("ELMA_HTTP_" + response.status);
    const result = row(await response.json());
    if (result.success !== true)
      throw new ElmaError(result.success === false ? "ELMA_READ_REFUSED" : "ELMA_RESPONSE_INVALID");
    return result;
  }

  async function reply(get: () => Promise<unknown>) {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await get()) }] };
    } catch (e) {
      const code = e instanceof ElmaError ? e.message : "ELMA_READ_UNAVAILABLE";
      return { isError: true, content: [{ type: "text" as const, text: code }] };
    }
  }

  async function myTask(taskId: string) {
    const t = task((await read("tasks/" + taskId + "/get")).data);
    if (t.id !== taskId || !t.performers.includes(userId)) throw new ElmaError("ELMA_ACCESS_DENIED");
    return t;
  }

  async function optionalRead(path: string, body?: Row): Promise<Row | null> {
    try {
      return await read(path, body);
    } catch (error) {
      if (error instanceof ElmaError && ["ELMA_HTTP_403", "ELMA_HTTP_404"].includes(error.message))
        return null;
      throw error;
    }
  }

  async function fileInfo(fileId: string) {
    const result = await optionalRead("disk/file/" + fileId).catch(() => null);
    if (!result) return null;
    const f = row(result.file);
    if (id(f.__id) !== fileId) return invalidResponse();
    return { name: str(f.__name) ?? str(f.name) ?? str(f.originalName),
      version: typeof f.version === "number" && Number.isSafeInteger(f.version) && f.version >= 0 ? String(f.version) : null };
  }

  async function statusLabel(raw: unknown, fallback: string | null): Promise<string | null> {
    const value = record.safeParse(raw);
    if (!value.success || underApproval(raw)) return fallback;
    const { status, code } = value.data;
    if (typeof status !== "number" && typeof code !== "string") return fallback;
    // Resolve the tenant's current status label; inaccessible metadata must not conceal an accessible card.
    const settings = await optionalRead(catalog + "/settings/status").catch(() => null);
    if (!Array.isArray(settings?.statusItems)) return fallback;
    const matches = settings.statusItems.filter(s => s && (typeof status !== "number" || s.id === status) &&
      (typeof code !== "string" || s.code === code));
    return matches.length === 1 ? str(matches[0].name) ?? fallback : fallback;
  }

  async function performerNames(tasks: ReturnType<typeof task>[]): Promise<Record<string, string>> {
    const names: Record<string, string> = {};
    const requested = [...new Set(tasks.flatMap((t) => t.performers))];
    for (let start = 0; start < requested.length; start += 50) {
      const batch = requested.slice(start, start + 50);
      const result = await optionalRead("user/list", { ids: batch, from: 0, size: batch.length });
      if (!result) continue;
      const users = row(result.result).result;
      if (!Array.isArray(users)) return invalidResponse();
      for (const value of users) {
        const user = row(value);
        const userId = id(user.__id);
        if (!userId || !batch.includes(userId)) return invalidResponse();
        const full = record.safeParse(user.fullname);
        if (!full.success) continue;
        const label = [full.data.firstname, full.data.lastname].map(str).filter(Boolean).join(" ");
        if (label) names[userId] = label;
      }
    }
    return names;
  }

  server.tool(
    "list_my_tasks",
    "Открытые входящие задачи текущего сотрудника.",
    page,
    async ({ from, size }) =>
      reply(async () => {
        const data = await read("tasks/list/income", { closed: false, from, size });
        return pageResult(data, from, size, (r) => {
          const t = task(r);
          if (!t.performers.includes(userId)) throw new ElmaError("ELMA_ACCESS_DENIED");
          return t;
        });
      }),
  );

  server.tool(
    "list_my_contracts",
    "Договоры автора или ответственного. Отбор по статусу согласования, точному номеру и дате обновления.",
    {
      ...page,
      number: z.string().trim().min(1).max(200).optional(),
      underApproval: z.boolean().optional(),
      updated: updateRange.optional(),
    },
    async ({ from, size, number, underApproval: onlyApprovals, updated }) =>
      reply(async () => {
        const mine = { or: [{ tf: { __createdBy: userId } }, { tf: { responsible: userId } }] };
        const conditions: Row[] = [mine];
        if (number !== undefined) conditions.push({ eq: [{ field: "contract_number" }, { const: number }] });
        if (updated?.from) conditions.push({ gte: [{ field: "__updatedAt" }, { const: updated.from }] });
        if (updated?.before) conditions.push({ lt: [{ field: "__updatedAt" }, { const: updated.before }] });
        const result = await read(catalog + "/list", {
          active: true,
          from,
          size,
          filter: conditions.length === 1 ? mine : { and: conditions },
          ...(onlyApprovals ? { statusCode: [approvalCode] } : {}),
          sortExpressions: [{ field: "__updatedAt", ascending: false }, { field: "__id", ascending: true }],
        });
        return pageResult(result, from, size, (r) => {
          if (!owned(r, userId)) throw new ElmaError("ELMA_ACCESS_DENIED");
          if (number !== undefined && r.contract_number !== number) return invalidResponse();
          if (onlyApprovals && !underApproval(r.__status)) return invalidResponse();
          if (updated) {
            const time = Date.parse(str(r.__updatedAt) ?? "");
            if (!Number.isFinite(time) || (updated.from && time < Date.parse(updated.from)) ||
                (updated.before && time >= Date.parse(updated.before))) return invalidResponse();
          }
          return contract(r);
        });
      }),
  );

  server.tool(
    "get_contract",
    "Договор автора, ответственного или действующего исполнителя.",
    idArg,
    async ({ id: contractId }) =>
      reply(async () => {
        const c = row((await read(catalog + "/" + contractId + "/get")).item);
        const view = contract(c);
        if (
          view.id !== contractId ||
          c.__deletedAt ||
          !(owned(c, userId) || view.tasks.some((t) => t.performers.includes(userId)))
        )
          throw new ElmaError("ELMA_ACCESS_DENIED");
        const main = Array.isArray(c.contract_file) && c.contract_file.length === 1 && id(c.contract_file[0]);
        const attached = [...new Set(ids(c.additional_documents))];
        const [file, attachments, names, status] = await Promise.all([
          main ? fileInfo(main) : null, Promise.all(attached.slice(0, 5).map(fileInfo)), performerNames(view.tasks),
          statusLabel(c.__status, view.status),
        ]);
        return {
          ...view,
          status,
          version: file?.version ?? null,
          attachments: { total: attached.length, items: attachments.filter(f => f !== null) },
          tasks: view.tasks.map((t) => ({
            ...t,
            performerNames: Object.fromEntries(
              t.performers.filter((actor) => names[actor]).map((actor) => [actor, names[actor]]),
            ),
          })),
        };
      }),
  );

  server.tool("get_task", "Актуальное назначение личной задачи.", idArg, async ({ id }) =>
    reply(() => myTask(id)),
  );

  server.tool(
    "get_task_process",
    "Экземпляр процесса назначенной сотруднику задачи.",
    idArg,
    async ({ id: taskId }) =>
      reply(async () => {
        const t = await myTask(taskId);
        if (!t.instanceId) return { instance: null };
        const p = row((await read("bpm/instance/" + t.instanceId + "/get", {})).data);
        if (id(p.__id) !== t.instanceId) return invalidResponse();
        return {
          instance: {
            id: t.instanceId,
            name: str(p.__name),
            state: str(p.__state),
            updatedAt: str(p.__updatedAt),
          },
        };
      }),
  );

  server.tool(
    "get_task_exits",
    "Доступные выходы назначенной сотруднику задачи.",
    idArg,
    async ({ id: taskId }) =>
      reply(async () => {
        await myTask(taskId);
        const data = (await read("tasks/" + taskId + "/exits")).data;
        const exits = Array.isArray(data) ? data : row(data).exits;
        if (!Array.isArray(exits)) return invalidResponse();
        return {
          items: exits.map((value) => {
            const e = row(value);
            return { id: id(e.id ?? e.__id) ?? invalidResponse(), name: str(e.name ?? e.__name) ?? invalidResponse() };
          }),
        };
      }),
  );

  return server;
}
