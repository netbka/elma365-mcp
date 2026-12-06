import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { designerBaseUrl, getPage } from "../designer/session.js";

const segment = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u);
const address = { namespace: segment, code: segment };
const args = z.object({
  ...address, id: z.string().uuid(), expectedIcon: z.string().nullable(),
  icon: z.string().min(1).describe("Код иконки ELMA, например calculator_alt"),
});

async function menuEntry(key: { namespace: string; code: string }, change?: z.infer<typeof args>) {
  const page = await getPage();
  return page.evaluate(async ({ base, key, change }) => {
    const endpoint = base + "/api/pages/" + encodeURIComponent(key.namespace) + "/" + encodeURIComponent(key.code);
    const options = { credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store" } as const;
    async function load() {
      const response = await fetch(endpoint, options);
      if (!response.ok) throw new Error(`Чтение пункта меню: HTTP ${response.status}`);
      const value = await response.json();
      if (!value || typeof value.__id !== "string" || !Object.hasOwn(value, "icon") ||
          (value.icon !== null && typeof value.icon !== "string")) throw new Error("Неизвестный формат пункта меню.");
      return value;
    }
    const value = await load();
    if (change) {
      if (value.__id !== change.id || value.icon !== change.expectedIcon) throw new Error("Пункт меню изменился.");
      if (value.icon !== change.icon) {
        const response = await fetch(base + "/api/pages/" + change.id, {
          ...options, method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...value, icon: change.icon }),
        });
        if (!response.ok) throw new Error(`Сохранение пункта меню: HTTP ${response.status}. Перечитайте пункт перед повтором.`);
        const after = await load();
        if (after.__id !== change.id || after.icon !== change.icon) throw new Error("Сохранение иконки не подтверждено.");
        return { id: after.__id, icon: after.icon };
      }
    }
    return { id: value.__id, icon: value.icon };
  }, { base: designerBaseUrl(), key, change });
}

export function registerMenuTools(server: McpServer) {
  server.tool("get_menu_item", "Прочитать UUID и иконку страницы меню через сессию ELMA.", address,
    async key => ({ content: [{ type: "text", text: JSON.stringify(await menuEntry(key)) }] }));
  server.tool("set_menu_icon", "Изменить иконку страницы меню и перечитать результат.", args.shape,
    async params => ({ content: [{ type: "text", text: JSON.stringify(await menuEntry(params, params)) }] }));
}
