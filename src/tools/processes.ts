import { z } from "zod";
import { elmaRequest } from "../client.js";
import { codeSegment } from "../designer/api.js";

export const getProcessesSchema = z.object({
  namespace: codeSegment.describe("Код раздела, например contract_management"),
  appCode: codeSegment.optional().describe("Код приложения, если нужны только его процессы"),
});

const processList = z.object({ result: z.object({ result: z.array(z.record(z.unknown())).nullable(), total: z.number() }) });

export async function handleGetProcesses(params: z.infer<typeof getProcessesSchema>): Promise<string> {
  const app = params.appCode ? `/apps/${encodeURIComponent(params.appCode)}` : "";
  const reply = await elmaRequest("GET", `scheme/namespaces/${encodeURIComponent(params.namespace)}${app}/processes`);
  const { result } = processList.parse(reply);
  return JSON.stringify({ total: result.total, processes: result.result ?? [] }, null, 2);
}

export const startProcessSchema = z.object({
  namespace: codeSegment.describe("Раздел процесса из get_processes. Для процесса приложения — раздел.приложение, например contract_management.contracts"),
  code: codeSegment.describe("Код процесса"),
  context: z.record(z.unknown()).optional().describe("Контекст запуска (входные параметры процесса)"),
});

const started = z.object({ context: z.object({ __id: z.string().uuid(), __state: z.string().optional() }).passthrough() });

export async function handleStartProcess({ namespace, code, context }: z.infer<typeof startProcessSchema>): Promise<string> {
  const reply = await elmaRequest("POST",
    `bpm/template/${encodeURIComponent(namespace)}/${encodeURIComponent(code)}/run`, { context: context ?? {} });
  const run = started.safeParse(reply);
  if (!run.success) {
    throw new Error("ELMA приняла запуск, но не вернула идентификатор экземпляра. Не запускайте повторно: проверьте список запусков.");
  }
  return JSON.stringify({ instanceId: run.data.context.__id, namespace, code, state: run.data.context.__state }, null, 2);
}
