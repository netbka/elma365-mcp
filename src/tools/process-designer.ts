import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import { z } from "zod";
import { codeSegment, textReply } from "../designer/api.js";
import { designerBaseUrl, getPage } from "../designer/session.js";
import { compiledScript, hasFunctions } from "./process-runtime.js";

const processId = { id: z.string().uuid().describe("UUID шаблона бизнес-процесса") };
const publishArgs = z.object({
  ...processId,
  expectedVersion: z.number().int().nonnegative(),
  expectedDigest: z.string().regex(/^[0-9a-f]{64}$/).describe("digest проверенного черновика из get_process_draft"),
  comment: z.string().trim().min(1),
});

const parts = ["process", "context", "scripts", "settings", "forms"] as const;
const revision = z.object({ version: z.number().int().nonnegative() }).passthrough();
function snapshot(body: unknown) {
  const value = revision.parse(body);
  if (parts.some(key => !Object.hasOwn(value, key))) throw new Error("ELMA вернула неполную версию процесса.");
  const content = Object.fromEntries(parts.map(key => [key, value[key]]));
  const json = JSON.stringify(content, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  return { version: value.version, digest: createHash("sha256").update(json).digest("hex"), content };
}

/**
 * Saving in the Designer rewrites defaults (drops loop: "none", adds false flags), which is common for imported
 * processes. Such values mean the same as an absent key, so they are left out when two versions are compared.
 */
function meaning(content: unknown): string {
  const clean = (v: unknown): unknown => Array.isArray(v) ? v.map(clean) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v)
      .filter(([key, x]) => x !== null && x !== undefined && x !== false && x !== "" && !(key === "loop" && x === "none"))
      .map(([key, x]) => [key, clean(x)] as const).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v;
  return JSON.stringify(clean(content));
}

async function read(page: Page, path: string) {
  return page.evaluate(async url => {
    const response = await fetch(url, { credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store" });
    return { status: response.status, body: response.ok ? await response.json() : null };
  }, designerBaseUrl() + path);
}

async function draft(page: Page, id: string) {
  const { status, body } = await read(page, "/api/bpm/templates/" + id);
  if (status !== 200 || body?.__id !== id || typeof body.draft !== "boolean") {
    throw new Error(`Не удалось прочитать шаблон процесса (HTTP ${status}).`);
  }
  return { id, draft: body.draft as boolean, namespace: body.namespace, code: body.code, ...snapshot(body) };
}

const runtimeState = (scripts: unknown, compiled: string) => {
  const functions = hasFunctions(scripts);
  return {
    sourceHasFunctions: functions, runtimeLength: compiled.length,
    runtimeDigest: createHash("sha256").update(compiled).digest("hex"), ok: !functions || compiled.trim() !== "",
  };
};

/** Publishing is already done here, so a failed export is reported next to the version instead of hiding it. */
async function checkRuntime(page: Page, { version, namespace, code, scripts }: Awaited<ReturnType<typeof publish>>) {
  if (!hasFunctions(scripts)) return { status: "skipped", reason: "В скрипте процесса нет функций." };
  let state: ReturnType<typeof runtimeState>;
  try {
    state = runtimeState(scripts, await compiledScript(page, String(namespace), String(code)));
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
  }
  if (!state.ok) {
    throw new Error(`Версия ${version} опубликована, но собранный код процесса пуст: функции скрипта не выполнятся. Вызовите rebuild_process.`);
  }
  return { status: "ok", ...state };
}

/**
 * ELMA's process service crashes ("concurrent map iteration and map write", seen on DEV2 2026-12-25) when a template
 * is read while the Designer is loading templates itself. Let the page finish before sending our own reads.
 */
const settled = (page: Page) => page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});

async function openEditor(source: Page, id: string) {
  const origin = designerBaseUrl();
  const lockPath = "/api/bpm/templates/" + id + "/lock";
  const lock = await read(source, lockPath);
  if (lock.status !== 404) throw new Error(`Нельзя открыть процесс в Конструкторе: его редактируют (lock HTTP ${lock.status}).`);
  const page = await source.context().newPage();
  try {
    const [acquired] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + lockPath && r.request().method() === "POST"),
      page.goto(origin + "/admin/process/" + id, { waitUntil: "domcontentloaded" }),
    ]);
    if (!acquired.ok()) throw new Error("Конструктор не получил блокировку процесса.");
    await settled(page);
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}

async function leaveEditor(page: Page, id: string) {
  const lockUrl = designerBaseUrl() + "/api/bpm/templates/" + id + "/lock";
  try {
    await Promise.all([
      page.waitForResponse(r => r.url() === lockUrl && r.request().method() === "DELETE" && r.ok(), { timeout: 8000 }),
      page.getByText("arrow_left", { exact: true }).first().click({ timeout: 5000 }),
    ]);
    await settled(page);
    return true;
  } catch {
    return false;
  } finally {
    await page.close();
  }
}

/**
 * ELMA compiles a script when the Designer publishes it, and the Designer publishes only a draft. So the draft is
 * made exactly as a person makes it: add a space, save, remove it, save. The digest proves nothing else changed.
 */
async function rebuild(args: z.infer<typeof publishArgs>) {
  const source = await getPage();
  const before = await draft(source, args.id);
  if (before.draft) throw new Error("У процесса уже есть черновик. Опубликуйте его через publish_process_draft или уберите в Конструкторе.");
  if (before.version !== args.expectedVersion || before.digest !== args.expectedDigest) {
    throw new Error("Процесс изменился. Прочитайте его заново через get_process_draft.");
  }
  const script = before.content.scripts;
  if (typeof script !== "string" || !script) throw new Error("У процесса нет скрипта: пересобирать нечего.");
  if (/\r\n/.test(script) && /(^|[^\r])\n/.test(script)) {
    throw new Error("В скрипте смешаны переводы строк: редактор изменил бы текст. Пересборка не начата.");
  }
  const page = await openEditor(source, args.id);
  let saved = false;
  let failure: unknown;
  let ready = before;
  try {
    await page.getByText("Скрипты", { exact: true }).first().click();
    const lines = page.locator(".view-lines").first();
    await lines.waitFor({ state: "visible", timeout: 20_000 });
    const save = async (key: "Space" | "Backspace", expected: string) => {
      // «Сохранить» takes the focus away, so the cursor is put back to the end of the text every time.
      await lines.click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("Control+End");
      await page.keyboard.press(key);
      const url = designerBaseUrl() + "/api/bpm/templates/" + args.id;
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === url && r.request().method() === "PUT", { timeout: 20_000 }),
        page.getByRole("button", { name: "Сохранить" }).first().click(),
      ]);
      saved = true;
      if (!response.ok()) throw new Error(`Сохранение черновика: HTTP ${response.status()}.`);
      const current = await draft(page, args.id);
      if (!current.draft || current.content.scripts !== expected) throw new Error("Сохранённый черновик не совпал с ожидаемым текстом.");
      return current;
    };
    await save("Space", script + " ");
    ready = await save("Backspace", script);
    if (meaning(ready.content) !== meaning(before.content)) throw new Error("Конструктор изменил в процессе не только скрипт.");
  } catch (error) {
    failure = error;
  }
  const released = await leaveEditor(page, args.id);
  if (failure) {
    const state = saved ? "Остался неопубликованный черновик, опубликованная версия не изменена." : "Черновик не создан.";
    throw new Error(`${failure instanceof Error ? failure.message : String(failure)} ${state}`, { cause: failure });
  }
  if (!released) throw new Error("Черновик готов, но редактор не снял блокировку. Проверьте процесс и опубликуйте через publish_process_draft.");
  const result = await publish({ ...args, expectedVersion: ready.version, expectedDigest: ready.digest });
  return { ...result, rebuilt: true, previousVersion: before.version };
}

async function publish(args: z.infer<typeof publishArgs>) {
  const source = await getPage();
  const path = "/api/bpm/templates/" + args.id;
  async function checkDraft(page: Page) {
    const current = await draft(page, args.id);
    if (!current.draft || current.version !== args.expectedVersion || current.digest !== args.expectedDigest) {
      throw new Error("Содержимое или версия черновика изменились. Прочитайте черновик заново.");
    }
    return current;
  }
  await checkDraft(source);
  const page = await openEditor(source, args.id);
  const origin = designerBaseUrl();
  let submitted = false;
  let confirmedVersion: number | undefined;
  try {
    const expected = meaning((await checkDraft(page)).content);
    const [validation] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + "/api/bpm/templates/validate" && r.request().method() === "PUT"),
      page.getByRole("button", { name: /Проверить/ }).click(),
    ]);
    const verdict = z.object({ errors: z.array(z.object({ level: z.string().optional() })).optional() }).strict();
    const verdictText = await validation.text();
    const validated = validation.status() === 200 && verdict.safeParse(verdictText.trim() ? JSON.parse(verdictText) : {});
    if (!validated || !validated.success || validated.data.errors?.some(e => e.level !== "warning")) {
      throw new Error("Конструктор не подтвердил успешную проверку черновика.");
    }
    await page.getByRole("button", { name: /Опубликовать/ }).click();
    const dialog = page.locator("elma-modal-window, [role=dialog], .modal-content")
      .filter({ hasText: /комментарий к публикуемой версии/i }).last();
    await dialog.locator("textarea, input[type=text]").first().fill(args.comment);
    await checkDraft(page);
    submitted = true;
    const [saved] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path && r.request().method() === "PUT"),
      dialog.getByRole("button", { name: /Опубликовать/ }).click(),
    ]);
    if (!saved.ok()) throw new Error(`HTTP ${saved.status()}`);
    let current = await draft(page, args.id);
    for (let i = 0; current.draft && current.version === args.expectedVersion && i < 8; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      current = await draft(page, args.id);
    }
    if (current.draft || current.version !== args.expectedVersion + 1 || meaning(current.content) !== expected) {
      throw new Error("Текущая версия расходится с ожидаемой.");
    }
    const published = await read(page, `/api/bpm/templates/public/${args.id}/${current.version}`);
    const result = published.status === 200 && snapshot(published.body);
    if (!result || result.version !== current.version || meaning(result.content) !== expected) {
      throw new Error("Опубликованное содержимое не подтверждено.");
    }
    confirmedVersion = current.version;
    return {
      id: args.id, version: current.version, digest: current.digest, published: true,
      namespace: current.namespace, code: current.code, scripts: current.content.scripts,
    };
  } catch (error) {
    if (submitted) throw new Error("Публикация отправлена, но результат не подтверждён. Перечитайте версию перед повтором.", { cause: error });
    throw error;
  } finally {
    if (!await leaveEditor(page, args.id)) {
      const outcome = confirmedVersion !== undefined ? `Версия ${confirmedVersion} опубликована.`
        : submitted ? "Результат публикации не подтверждён." : "Команда публикации не отправлена.";
      throw new Error(outcome + " Не подтверждено освобождение блокировки редактором. Проверьте состояние процесса.");
    }
  }
}

export function registerProcessDesigner(server: McpServer) {
  const publishing = new Set<string>();
  async function exclusive(args: z.infer<typeof publishArgs>, action: typeof publish) {
    if (publishing.has(args.id)) throw new Error("Этот процесс уже публикуется.");
    publishing.add(args.id);
    try {
      const result = await action(args);
      const { scripts: _, ...reply } = result;
      return textReply({ ...reply, runtime: await checkRuntime(await getPage(), result) });
    } finally {
      publishing.delete(args.id);
    }
  }
  server.tool("get_process_draft", "Прочитать текущую версию шаблона процесса, его содержимое и контрольную сумму.", processId,
    async ({ id }) => ({ content: [{ type: "text", text: JSON.stringify(await draft(await getPage(), id)) }] }));
  server.tool("publish_process_draft",
    "Проверить и опубликовать существующий черновик процесса через Конструктор. После публикации проверяет, что собранный код не пуст.",
    publishArgs.shape, async args => exclusive(args, publish));
  server.tool("rebuild_process",
    "Собрать код опубликованного процесса заново без изменения текста и схемы: создаёт черновик с тем же содержимым и публикует новую версию.",
    publishArgs.shape, async args => exclusive(args, rebuild));
  server.tool("get_process_runtime",
    "Прочитать собранный код опубликованного процесса и проверить, что он не пуст, если в исходнике есть функции. Выполняет экспорт раздела или приложения, обычно до минуты.", {
      namespace: codeSegment.describe("Раздел процесса, например contract_management.contracts"), code: codeSegment.describe("Код процесса"),
      includeCode: z.boolean().default(false).describe("Вернуть текст собранного кода"),
    }, async ({ namespace, code, includeCode }) => {
      const page = await getPage();
      const { status, body } = await read(page, `/api/bpm/templates/byCode/${encodeURIComponent(namespace)}/${encodeURIComponent(code)}`);
      if (status !== 200 || typeof body?.__id !== "string") throw new Error(`Процесс ${namespace}/${code} не найден (HTTP ${status}).`);
      // A draft keeps the number of the version it was made from, and the export carries that published version.
      const published = await read(page, `/api/bpm/templates/public/${body.__id}/${body.version}`);
      if (published.status !== 200) throw new Error(`Опубликованная версия процесса не прочитана (HTTP ${published.status}).`);
      const compiled = await compiledScript(page, namespace, code);
      return textReply({
        id: body.__id, namespace, code, version: published.body.version, hasDraft: body.draft,
        ...runtimeState(published.body.scripts, compiled), ...(includeCode ? { compiled } : {}),
      });
    });
}
