import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sessionCall, textReply } from "../designer/api.js";
import { getPage } from "../designer/session.js";

const PAGE = 200;
const person = z.union([z.string(), z.array(z.string()).transform(v => v[0] ?? ""), z.null()]).optional().transform(v => v ?? "");
const row = z.object({
  __id: z.string(), __deletedAt: z.string().nullish(), isInterrupted: z.boolean().nullish(),
  type: z.array(z.object({ code: z.string(), name: z.string().nullish() })).nullish(),
  reassignTasksOnStart: z.boolean().nullish(), absent: person, replacement: person, begin: z.string(), end: z.string(),
});

/** Current substitutions of one absent user. The public API does not expose them, only the signed-in session does. */
export async function activeSubstitutions(userId: string, now = Date.now()) {
  const page = await getPage();
  const rows: z.infer<typeof row>[] = [];
  for (let from = 0; ; from += PAGE) {
    const { status, body } = await sessionCall(page, "POST", "/api/auth/substitutions/list", { from, size: PAGE });
    if (status !== 200) throw new Error(`Чтение замещений: HTTP ${status}`);
    const part = z.object({ result: z.array(row).nullable() }).parse(body).result ?? [];
    rows.push(...part);
    if (part.length < PAGE) break;
  }
  return rows
    .filter(s => s.absent === userId && !s.isInterrupted && !s.__deletedAt
      && Date.parse(s.begin) <= now && now <= Date.parse(s.end))
    .map(s => ({
      id: s.__id, substituteId: s.replacement, begin: s.begin, end: s.end, types: s.type ?? [],
      // Checked live on DEV2: ELMA hands a reassigned task to the substitute only with this setting, whatever the type.
      redirectsTasks: s.reassignTasksOnStart === true,
    }));
}

export function registerSubstitutionTools(server: McpServer) {
  server.tool("get_user_substitutions",
    "Действующие сейчас замещения пользователя: период, заместитель и тип. Требует учётную запись Конструктора с доступом к списку замещений.",
    { userId: z.string().uuid().describe("UUID отсутствующего пользователя") },
    async ({ userId }) => textReply({ userId, substitutions: await activeSubstitutions(userId) }));
}
