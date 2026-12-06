import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import { z } from "zod";
import { designerBaseUrl, getPage } from "../designer/session.js";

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
  return { id, draft: body.draft as boolean, ...snapshot(body) };
}

async function publish(args: z.infer<typeof publishArgs>) {
  const source = await getPage();
  const path = "/api/bpm/templates/" + args.id;
  async function checkDraft(page: Page) {
    const current = await draft(page, args.id);
    if (!current.draft || current.version !== args.expectedVersion || current.digest !== args.expectedDigest) {
      throw new Error("Содержимое или версия черновика изменились. Прочитайте черновик заново.");
    }
  }
  await checkDraft(source);
  const lock = await read(source, path + "/lock");
  if (lock.status !== 404) throw new Error(`Нельзя открыть черновик для публикации (lock HTTP ${lock.status}).`);
  const page = await source.context().newPage();
  const origin = designerBaseUrl();
  const editor = origin + "/admin/process/" + args.id;
  let opened = false;
  let submitted = false;
  let confirmedVersion: number | undefined;
  try {
    const [acquired] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path + "/lock" && r.request().method() === "POST"),
      page.goto(editor, { waitUntil: "domcontentloaded" }),
    ]);
    if (!acquired.ok()) throw new Error("Конструктор не получил блокировку черновика.");
    opened = true;
    await checkDraft(page);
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
    if (current.draft || current.version !== args.expectedVersion + 1 || current.digest !== args.expectedDigest) {
      throw new Error("Текущая версия расходится с ожидаемой.");
    }
    const published = await read(page, `/api/bpm/templates/public/${args.id}/${current.version}`);
    const result = published.status === 200 && snapshot(published.body);
    if (!result || result.version !== current.version || result.digest !== current.digest) {
      throw new Error("Опубликованное содержимое не подтверждено.");
    }
    confirmedVersion = current.version;
    return { id: args.id, version: current.version, digest: current.digest, published: true };
  } catch (error) {
    if (submitted) throw new Error("Публикация отправлена, но результат не подтверждён. Перечитайте версию перед повтором.", { cause: error });
    throw error;
  } finally {
    try {
      if (opened) {
        await Promise.all([
          page.waitForResponse(r => r.url() === origin + path + "/lock" && r.request().method() === "DELETE" && r.ok(), { timeout: 8000 }),
          page.getByText("arrow_left", { exact: true }).first().click({ timeout: 5000 }),
        ]);
      }
    } catch {
      const outcome = confirmedVersion !== undefined ? `Версия ${confirmedVersion} опубликована.`
        : submitted ? "Результат публикации не подтверждён." : "Команда публикации не отправлена.";
      throw new Error(outcome + " Не подтверждено освобождение блокировки редактором. Проверьте состояние процесса.");
    } finally {
      await page.close();
    }
  }
}

export function registerProcessDesigner(server: McpServer) {
  const publishing = new Set<string>();
  server.tool("get_process_draft", "Прочитать текущую версию шаблона процесса, его содержимое и контрольную сумму.", processId,
    async ({ id }) => ({ content: [{ type: "text", text: JSON.stringify(await draft(await getPage(), id)) }] }));
  server.tool("publish_process_draft", "Проверить и опубликовать существующий черновик процесса через Конструктор.", publishArgs.shape,
    async args => {
      if (publishing.has(args.id)) throw new Error("Этот процесс уже публикуется.");
      publishing.add(args.id);
      try {
        return { content: [{ type: "text", text: JSON.stringify(await publish(args)) }] };
      } finally {
        publishing.delete(args.id);
      }
    });
}
