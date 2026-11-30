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
const registers = {
  incoming: { app: "correspondence_all/incoming_letters", numbers: ["incoming_number"], date: "date_of_registration" },
  outgoing: { app: "correspondence_all/outgoing_letters", numbers: ["outgoing_number"], date: "date_registration" },
  power: { app: "procuratory/procuratory", numbers: ["registration_number"], date: "date_of_issue" },
  counterparty: { app: "_clients/_companies", numbers: ["_inn"], date: "__statusChangedAt" },
  bond: { app: "bonds/bond_issue", numbers: ["depository_issue_code", "issue_registration_number"], date: "date_of_registration" },
  addendum: { app: "contract_management/additional_docs", numbers: ["registration_number"], date: "date_of_conclusion" },
} as const;
type Register = keyof typeof registers;
const numberArg = z.string().trim().min(1).max(120).regex(/^[\p{L}\p{N}№#][\p{L}\p{N} ./()№#_–—-]*$/u);
const bondArg = z.string().trim().min(1).max(64).regex(/^[a-zа-яё0-9][a-zа-яё0-9./_–—-]*$/iu);
function selected(...fields: string[]) {
  return Object.fromEntries(fields.map(field => [field, true]));
}
function dateValue(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T[0-9:.+Z-]+)?$/.test(value) &&
    Number.isFinite(Date.parse(value)) ? value : null;
}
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

function activeAssignment(c: Row, userId: string): boolean {
  return Array.isArray(c.__tasks) && c.__tasks.some(t => t &&
    ["assignment", "in_progress"].includes(t.state ?? t.status) && ids(t.performers).includes(userId));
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
  const server = new McpServer({ name: "elma365-employee", version: "0.4.0" });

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

  async function userNames(requested: string[]): Promise<Record<string, string>> {
    const names: Record<string, string> = {};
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

  function checkContract(c: Row, expected: string) {
    if (id(c.__id) !== expected || c.__deletedAt || !(owned(c, userId) || activeAssignment(c, userId)))
      throw new ElmaError("ELMA_ACCESS_DENIED");
  }

  async function personalContractFields(contractId: string, ...extra: string[]) {
    const response = await read(catalog + "/list", { active: true, ids: [contractId], from: 0, size: 1,
      fields: selected("__id", "__deletedAt", "__createdBy", "responsible", "__tasks", ...extra) });
    const found = pageResult(response, 0, 1, c => c);
    if (found.total !== 1 || found.items.length !== 1) throw new ElmaError("ELMA_ACCESS_DENIED");
    checkContract(found.items[0], contractId);
    return found.items[0];
  }

  async function registerPage(kind: Register, from: number, size: number, query?: string, parent?: string) {
    const spec = registers[kind];
    const filters: Row[] = [];
    const fields = ["__id", "__deletedAt", spec.date, ...spec.numbers];
    if (kind !== "bond") fields.push("__status");
    if (kind === "power") {
      fields.push("__createdBy", "__tasks_performers", "__tasks");
      filters.push({ or: [{ tf: { __createdBy: userId } }, { tf: { __tasks_performers: userId } }] });
    }
    if (kind === "counterparty") fields.push("counterparty_type");
    if (kind === "addendum") {
      if (!parent) return invalidResponse();
      await personalContractFields(parent);
      fields.push("related_contract");
      filters.push({ tf: { related_contract: parent } });
    }
    if (query !== undefined) {
      const exact = spec.numbers.map(field => ({ eq: [{ field }, { const: query }] }));
      filters.push(exact.length === 1 ? exact[0] : { or: exact });
    }
    if (!filters.length) return invalidResponse();
    const path = "app/" + spec.app;
    const data = await read(path + "/list", { active: true, from, size, fields: selected(...fields),
      filter: filters.length === 1 ? filters[0] : { and: filters },
      sortExpressions: [{ field: "__id", ascending: true }] });
    const result = pageResult(data, from, size, r => {
      if (r.__deletedAt || (kind === "power" && id(r.__createdBy) !== userId &&
          !(ids(r.__tasks_performers).includes(userId) && activeAssignment(r, userId))) ||
          (parent && !ids(r.related_contract).includes(parent))) throw new ElmaError("ELMA_ACCESS_DENIED");
      if (query !== undefined && !spec.numbers.some(field => r[field] === query)) return invalidResponse();
      if (kind === "counterparty" && Array.isArray(r.counterparty_type) && r.counterparty_type.some(t =>
        t && ["natural_person", "individual_entrepreneur", "self_employed"].includes(t.code))) return invalidResponse();
      return { id: id(r.__id) ?? invalidResponse(), number: query ?? str(r[spec.numbers[0]]),
        date: dateValue(r[spec.date]), rawStatus: r.__status };
    });
    if (result.items.length && from + result.items.length > result.total) return invalidResponse();
    const settings = kind !== "bond" && result.items.some(r => r.rawStatus) ?
      await optionalRead(path + "/settings/status").catch(() => null) : null;
    const statuses = Array.isArray(settings?.statusItems) ? settings.statusItems : [];
    const items = result.items.map(({ rawStatus, ...r }) => {
      const s = record.safeParse(rawStatus);
      const value = s.success ? s.data : {};
      const matches = typeof value.status !== "number" && typeof value.code !== "string" ? [] :
        statuses.filter(v => v && (typeof value.status !== "number" || v.id === value.status) &&
          (typeof value.code !== "string" || v.code === value.code) &&
          (!value.groupId || !v.groupId || v.groupId === value.groupId));
      return { ...r, status: matches.length === 1 ? str(matches[0].name) : null };
    });
    return { ...result, items };
  }

  server.tool("find_registered_letters", "Registered correspondence by its exact internal registration number.",
    { ...page, direction: z.enum(["incoming", "outgoing"]), number: numberArg },
    async ({ direction, number, from, size }) => reply(() => registerPage(direction, from, size, number)));
  server.tool("list_my_powers", "Powers of attorney created by me or with a current task assigned to me.",
    { ...page, number: numberArg.optional() },
    async ({ number, from, size }) => reply(() => registerPage("power", from, size, number)));
  server.tool("find_legal_counterparty", "Accessible corporate counterparty by exact ten-digit corporate INN.",
    { ...page, inn: z.string().trim().regex(/^\d{10}$/) },
    async ({ inn, from, size }) => reply(() => registerPage("counterparty", from, size, inn)));
  server.tool("find_bond_issue", "Accessible issue by exact depository code (ISIN) or registration number.",
    { ...page, code: bondArg }, async ({ code, from, size }) => reply(() => registerPage("bond", from, size,
      /^[a-z]{2}[a-z0-9]{9}[0-9]$/i.test(code) ? code.toUpperCase() : code)));
  server.tool("list_contract_addenda", "Accessible addenda explicitly linked to the personal contract.",
    { ...page, ...idArg }, async ({ id, from, size }) => reply(() => registerPage("addendum", from, size, undefined, id)));
  server.tool("list_contract_decisions", "Recorded approval decisions on a personal contract, newest dated entries first.",
    { ...page, ...idArg }, async ({ id, from, size }) => reply(async () => {
      const c = await personalContractFields(id, "approval_table");
      const table = record.safeParse(c.approval_table);
      if (!table.success || !Array.isArray(table.data.rows)) return invalidResponse();
      const rows = table.data.rows.map(r => row(r)).map(r => ({ r, date: dateValue(r.date) }));
      rows.sort((a, b) => (b.date ? Date.parse(b.date) : -Infinity) - (a.date ? Date.parse(a.date) : -Infinity));
      const slice = rows.slice(from, from + size);
      const actors = [...new Set(slice.flatMap(({ r }) => ids(r.user)))];
      if (actors.length > 50) return invalidResponse();
      const names = await userNames(actors);
      const items = slice.map(({ r, date }) => {
        const users = ids(r.user);
        return { date, resolution: str(r.resolution), isMine: users.includes(userId),
          actorNames: users.flatMap(user => names[user] ? [names[user]] : []), hasComment: Boolean(str(r.comment)),
          round: typeof r.agreement_circle === "number" && Number.isSafeInteger(r.agreement_circle) ? r.agreement_circle : null };
      });
      return { items, total: rows.length, nextFrom: from + items.length < rows.length ? from + items.length : null };
    }));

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
        checkContract(c, contractId);
        const main = Array.isArray(c.contract_file) && c.contract_file.length === 1 && id(c.contract_file[0]);
        const attached = [...new Set(ids(c.additional_documents))];
        const [file, attachments, names, status] = await Promise.all([
          main ? fileInfo(main) : null, Promise.all(attached.slice(0, 5).map(fileInfo)),
          userNames([...new Set(view.tasks.flatMap(t => t.performers))]),
          statusLabel(c.__status, view.status),
        ]);
        return {
          ...view,
          status,
          version: file?.version ?? null,
          exchange: { oneCIdPresent: Boolean(str(c.id_1c_uh)), oneCSyncAt: dateValue(c.syncdate_1c_uh),
            diadocLinked: Boolean(str(c.link_to_a_document_in_diadoc)) || ids(c.diadoc_incoming).length > 0 },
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
