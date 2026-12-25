import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import { z } from "zod";
import { codeSegment, downloadByHash, sessionCall, sessionGet, textReply, uploadToStorage } from "../designer/api.js";
import { getPage } from "../designer/session.js";

const BASE = "/api/templater/doctemplates";
const MAX_BYTES = 30 * 1024 * 1024;
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

const variable = z.object({ code: z.string().min(1), type: z.string(), array: z.boolean().nullish() }).passthrough();
const template = z.object({
  __id: z.string(), __name: z.string(), namespace: z.string(), extension: z.string(), fileId: z.string(),
  variables: z.array(variable).nullable().transform(v => v ?? []), __updatedAt: z.string().nullish(),
});
const fileMeta = z.object({ __id: z.string(), __name: z.string(), hash: z.string().min(1), size: z.number() });
type Variable = z.infer<typeof variable>;

const shape = (list: Variable[]) => list.map(v => ({ code: v.code, type: v.type, array: !!v.array }))
  .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

async function load(page: Page, id: string) {
  const value = template.parse(await sessionGet(page, `${BASE}/${id}`, "Шаблон документа"));
  if (value.__id !== id) throw new Error("ELMA вернула другой шаблон документа.");
  const meta = fileMeta.parse(await sessionGet(page, `/api/disk/files/${value.fileId}`, "Файл шаблона"));
  const bytes = await downloadByHash(page, meta.hash);
  if (bytes.length !== meta.size) throw new Error("Файл шаблона скачан не полностью.");
  const file = { name: meta.__name, size: bytes.length, sha256: sha256(bytes) };
  return {
    value, bytes,
    info: {
      id, name: value.__name, namespace: value.namespace, extension: value.extension, file, updatedAt: value.__updatedAt,
      digest: sha256(JSON.stringify([value.__name, value.fileId, file.sha256, shape(value.variables)])),
      variables: shape(value.variables),
    },
  };
}

const localPath = (extra: string) => z.string().refine(isAbsolute, "Нужен абсолютный путь").describe(extra);
const variableInput = z.object({
  code: z.string().min(1),
  type: z.string().regex(/^[A-Z][A-Z0-9_]*$/).refine(t => t !== "JSON", "JSON означает, что тип не выбран")
    .describe("Тип поля ELMA: STRING, FLOAT, DATETIME, EMAIL, PHONE, IMAGE и другие"),
}).passthrough();

const replaceArgs = z.object({
  id: z.string().uuid(),
  expectedDigest: z.string().regex(/^[0-9a-f]{64}$/).describe("digest из get_doc_template"),
  filePath: localPath("Абсолютный путь к новому файлу на компьютере, где работает MCP"),
  backupPath: localPath("Куда сохранить прежний файл. Существующий файл не перезаписывается"),
  variables: z.array(variableInput).default([])
    .describe("Типы новых переменных и изменения типов прежних. Для возврата прежнего файла передайте previousVariables из ответа замены"),
});

/** Same defaults the ELMA template card sends for a variable whose type has just been chosen. */
const newVariable = (code: string) => ({
  code, searchable: false, indexed: false, deleted: false, array: false, required: false, columned: false, columnName: "",
  single: false, defaultValue: null, calcByFormula: false, formula: "", data: {}, view: { name: code },
});

const parsed = z.object({
  variables: z.record(z.unknown()).nullish(),
  templateError: z.object({ location: z.string().nullish() }).passthrough().nullish(),
}).nullable();

async function replace(args: z.infer<typeof replaceArgs>) {
  const page = await getPage();
  const before = await load(page, args.id);
  const extension = extname(args.filePath).slice(1).toLowerCase();
  if (extension !== before.value.extension.toLowerCase()) {
    throw new Error(`Расширение файла .${extension} не совпадает с расширением шаблона .${before.value.extension}.`);
  }
  if (before.info.digest !== args.expectedDigest) throw new Error("Шаблон изменился. Прочитайте его заново через get_doc_template.");
  const bytes = await readFile(args.filePath);
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error("Файл пуст или больше 30 МБ.");
  if (["docx", "xlsx"].includes(extension) && bytes.subarray(0, 2).toString("latin1") !== "PK") {
    throw new Error(`Файл не похож на .${extension}.`);
  }

  // Uploading only stages the bytes; the template itself changes in the single PUT below.
  const hash = await uploadToStorage(page, bytes);
  const reply = await sessionCall(page, "PUT", `${BASE}/parse`, { extension, hash });
  if (reply.status !== 200) throw new Error(`Разбор шаблона: HTTP ${reply.status} ${reply.error}`);
  const content = parsed.parse(reply.body);
  if (content?.templateError) throw new Error(`Ошибка в тексте шаблона: ${content.templateError.location ?? "место не указано"}. Шаблон не изменён.`);

  const requested = new Map(args.variables.map(v => [v.code, v]));
  const existing = new Map(before.value.variables.map(v => [v.code, v]));
  const next: Variable[] = [];
  const untyped: string[] = [];
  for (const [rawCode, kind] of Object.entries(content?.variables ?? {})) {
    const code = rawCode.replace(/^\$/, "");
    const known = existing.get(code);
    const wanted = requested.get(code);
    if (!wanted && (!known || known.type === "JSON")) {
      untyped.push(code);
      continue;
    }
    // Field settings such as masks belong to the old type and are dropped together with it.
    const base = known && (!wanted || wanted.type === known.type) ? known : newVariable(code);
    next.push({ ...base, ...wanted, code, array: kind === "array" } as Variable);
  }
  const codes = new Set([...next.map(v => v.code), ...untyped]);
  // Not an error: previousVariables of a template may include fields its own file no longer uses.
  const ignoredVariables = [...requested.keys()].filter(code => !codes.has(code));
  if (untyped.length) throw new Error(`Не указан тип переменных: ${untyped.join(", ")}. Передайте их в variables. Шаблон не изменён.`);

  if ((await load(page, args.id)).info.digest !== args.expectedDigest) throw new Error("Шаблон изменился во время подготовки. Замена не выполнена.");
  await writeFile(args.backupPath, before.bytes, { flag: "wx" });
  const saved = await sessionCall(page, "PUT", `${BASE}/${args.id}`, {
    name: before.value.__name, file_name: basename(args.filePath), file_hash: hash, variables: next,
  });
  let after: Awaited<ReturnType<typeof load>>;
  try {
    after = await load(page, args.id);
  } catch (cause) {
    throw new Error(`Замена отправлена (HTTP ${saved.status}), но шаблон не удалось перечитать. Прежний файл: ${args.backupPath}`, { cause });
  }
  const mismatch = [
    ...(after.info.file.sha256 === sha256(bytes) ? [] : ["файл"]),
    ...(JSON.stringify(after.info.variables) === JSON.stringify(shape(next)) ? [] : ["переменные"]),
  ];
  if (saved.status !== 200 || mismatch.length) {
    throw new Error(`Замена не подтверждена (HTTP ${saved.status}${mismatch.length ? `, расходятся: ${mismatch.join(", ")}` : ""}). `
      + `Перечитайте шаблон. Прежний файл: ${args.backupPath}`);
  }
  const old = new Map(before.info.variables.map(v => [v.code, v]));
  const now = new Map(after.info.variables.map(v => [v.code, v]));
  return {
    replaced: true, backupPath: args.backupPath, before: before.info.file, after: after.info.file, digest: after.info.digest,
    variables: {
      added: [...now.values()].filter(v => !old.has(v.code)), removed: [...old.values()].filter(v => !now.has(v.code)),
      changed: [...now.values()].flatMap(v => {
        const was = old.get(v.code);
        return was && (was.type !== v.type || was.array !== v.array) ? [{ code: v.code, from: was, to: v }] : [];
      }),
    },
    ignoredVariables, previousVariables: before.value.variables,
  };
}

export function registerDocTemplateTools(server: McpServer) {
  server.tool("list_doc_templates", "Список шаблонов документов раздела или приложения. Требует учётную запись Конструктора.", {
    namespace: codeSegment.describe("Код раздела"), code: codeSegment.optional().describe("Код приложения"),
  }, async ({ namespace, code }) => {
    const scope = code ? `${namespace}.${code}` : namespace;
    const rows = z.array(template).nullable().parse(
      await sessionGet(await getPage(), `${BASE}/bynamespace/${encodeURIComponent(scope)}`, "Список шаблонов документов")) ?? [];
    return textReply({ total: rows.length, templates: rows.map(t => ({
      id: t.__id, name: t.__name, namespace: t.namespace, extension: t.extension, updatedAt: t.__updatedAt, variables: t.variables.length,
    })) });
  });
  server.tool("get_doc_template", "Прочитать шаблон документа: имя и контрольная сумма файла, переменные и их типы, digest для замены.",
    { id: z.string().uuid() }, async ({ id }) => textReply((await load(await getPage(), id)).info));
  server.tool("download_doc_template", "Сохранить текущий файл шаблона документа на компьютер, где работает MCP. Существующий файл не перезаписывается.", {
    id: z.string().uuid(), path: localPath("Абсолютный путь нового файла"),
  }, async ({ id, path }) => {
    const { info, bytes } = await load(await getPage(), id);
    await writeFile(path, bytes, { flag: "wx" });
    return textReply({ path, ...info.file, digest: info.digest });
  });
  server.tool("replace_doc_template",
    "Заменить файл шаблона документа и типы переменных. Останавливается, если шаблон изменился или у переменной нет типа. Прежний файл сохраняется в backupPath, результат перечитывается.",
    replaceArgs.shape, async args => textReply(await replace(args)));
}
