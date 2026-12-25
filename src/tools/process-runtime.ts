import type { Page } from "playwright";
import { z } from "zod";
import { downloadByHash, sessionCall, sessionGet } from "../designer/api.js";
import { readZipEntry } from "../designer/zip.js";

const DEADLINE = 180_000;
const exportTask = z.object({
  __id: z.string().uuid(), status: z.string(),
  steps: z.record(z.object({ label: z.string().nullish(), error: z.string().nullish() })).nullish(),
  result: z.object({
    success: z.boolean().nullish(), info: z.object({ file: z.object({ hash: z.string().min(1) }).nullish() }).nullish(),
  }).nullish(),
});

/** Comments are removed first: a new process carries only a commented-out sample, and its empty runtime is correct. */
export function hasFunctions(source: unknown): boolean {
  return typeof source === "string"
    && /\bfunction\b|=>/.test(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"));
}

/**
 * Compiled code of a published process. ELMA returns it only inside an export package:
 * processor.zip → resources/<namespace>/template/<code>.runtime.
 */
export async function compiledScript(page: Page, namespace: string, code: string): Promise<string> {
  const [section, app, ...rest] = namespace.split(".");
  if (rest.length) throw new Error(`Неизвестный вид раздела процесса: ${namespace}.`);
  const scope = app ? `application/${section}/${app}` : section.startsWith("ext_") ? `extension/${section}` : `namespace/${section}`;
  const start = await sessionCall(page, "POST", `/api/exchange/export/${scope}/to-file`, { name: "runtime-check", description: "" });
  if (start.status !== 200) throw new Error(`Экспорт для чтения собранного кода: HTTP ${start.status} ${start.error}`);
  let task = exportTask.parse(start.body);
  const taskPath = `/api/exchange/task/${task.__id}?useNewTask=true`;
  const deadline = Date.now() + DEADLINE;
  while (task.status !== "success" && task.status !== "error") {
    if (Date.now() > deadline) throw new Error("Экспорт для чтения собранного кода не завершился за 3 минуты.");
    await new Promise(resolve => setTimeout(resolve, 1000));
    task = exportTask.parse(await sessionGet(page, taskPath, "Состояние экспорта"));
  }
  const hash = task.result?.info?.file?.hash;
  if (task.status === "error" || !hash) {
    const reasons = Object.values(task.steps ?? {}).filter(s => s.error).map(s => `${s.label}: ${s.error}`).join("; ");
    throw new Error(`Экспорт для чтения собранного кода завершился с ошибкой${reasons ? ` — ${reasons.slice(0, 300)}` : ""}.`);
  }
  const processor = readZipEntry(await downloadByHash(page, hash), "processor.zip");
  const runtime = processor && readZipEntry(processor, `resources/${namespace}/template/${code}.runtime`);
  if (!runtime) throw new Error(`В экспорте нет собранного кода процесса ${namespace}/${code}.`);
  return z.object({ scripts: z.string() }).parse(JSON.parse(runtime.toString("utf8"))).scripts;
}
