// Standalone DEV2 acceptance harness, started by the ELMA repository's guarded stdio launcher.
// ELMA_TASK_ID=dev2-personal-fixtures-20261130, ELMA_MCP_ENTRYPOINT=<absolute path to this file>.
// Call dev2_assignment_fixture with role lawyer or corplawyer. Inspect the baseline, ensure once,
// then verify the assigned task. Preserve the private worktree receipts until acceptance ends.
// To retire the fixtures, call stop for each role and inspect again for zero active tasks.
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const task = "dev2-personal-fixtures-20261130";
const domain = "dev2-elma.idfeurasia.pro";
const roles = { lawyer: "Юрист", corplawyer: "Корпоративный юрист" };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const dir = path.join(process.cwd(), ".local", task);
const fail = (code) => {
  throw new Error(code);
};
if (
  process.env.ELMA_TASK_ID !== task ||
  path.basename(process.cwd()) !== task ||
  process.env.ELMA365_DOMAIN !== domain ||
  !process.env.ELMA365_TOKEN ||
  fs.realpathSync(dir) !== path.resolve(dir)
)
  fail("incorrect_harness_target");
const source =
  fs
    .readFileSync(
      "docs/task-records/dev2-full-sim-20261109/harness/setup.mjs",
      "utf8",
    )
    .split("export const U = {")[1]
    ?.split("};")[0] || "";
const ids = Object.fromEntries(
  Object.keys(roles).map((r) => [
    r,
    source.match(new RegExp("\\b" + r + ":\\s*'([a-f0-9-]+)'"))?.[1],
  ]),
);
if (
  !Object.values(ids).every((id) => uuid.test(id)) ||
  ids.lawyer === ids.corplawyer
)
  fail("invalid_reference");
const label = (r) => "[ТЕСТ] MCP DEV2 #1259 — " + roles[r];
const marker = (r) =>
  "Учебное поручение для приёмки личных задач. " + task + "/" + r;
const filename = (r, type) => path.join(dir, r + "." + type + ".json");
const read = (r, type) => {
  const file = filename(r, type);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    fail("state_unreadable");
  }
};
const writeOnce = (r, type, data) => {
  const fd = fs.openSync(filename(r, type), "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};
async function api(code, endpoint, body) {
  let res;
  try {
    res = await fetch("https://" + domain + "/pub/v1/" + endpoint, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + process.env.ELMA365_TOKEN,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(16000),
    });
  } catch {
    fail(code + "_transport");
  }
  if (!res.ok) fail(code + "_http_" + res.status);
  const data = await res.json().catch(() => fail(code + "_invalid_json"));
  if (data.success !== true) fail(code + "_rejected");
  return data;
}
function list(data, code) {
  const page = data.result;
  if (
    !Array.isArray(page?.result) ||
    !Number.isSafeInteger(page.total) ||
    page.total !== page.result.length
  ) {
    fail(
      code +
        "_rows_" +
        (Array.isArray(page?.result)
          ? String(page.result.length)
          : typeof page?.result) +
        "_total_" +
        (Number.isSafeInteger(page?.total)
          ? String(page.total)
          : typeof page?.total),
    );
  }
  return page.result;
}
async function subjects() {
  const data = await api("users", "user/list", {
    ids: Object.values(ids),
    from: 0,
    size: 2,
  });
  const rows = list(data, "users");
  if (rows.length !== 2) fail("user_missing");
  const verified = {};
  for (const role of Object.keys(roles)) {
    const user = rows.find((u) => u.__id === ids[role]);
    const name = String(user?.__name ?? "").toLocaleLowerCase();
    if (!user || user.__deletedAt) fail(role + "_actor_missing");
    const expectedRole = role === "corplawyer" ? "корпюрист" : "юрист";
    if (!name.includes(expectedRole)) fail(role + "_label_mismatch");
    if (!/сим[- ]?1109|sim[- ]?1109/i.test(name))
      fail(role + "_simulation_marker_mismatch");
    if (
      typeof user.email !== "string" ||
      !/^\S+\+[^@ ]+@[^@ ]+$/u.test(user.email)
    )
      fail(role + "_alias_mismatch");
    verified[role] = user.email.toLowerCase();
  }
  if (verified.lawyer === verified.corplawyer) fail("actors_collide");
  return verified;
}
async function instances(r) {
  const data = await api(
    "instances",
    "bpm/instance/bytemplate/system/task/list",
    {
      from: 0,
      size: 2,
      filter: { eq: [{ field: "__name" }, { const: label(r) }] },
    },
  );
  const rows = list(data, "instances");
  if (rows.some((row) => row.__name !== label(r)) || rows.length > 1)
    fail("unexpected_instance_match");
  return rows;
}
function belongs(instance, r) {
  return (
    uuid.test(instance?.__id) &&
    instance.__name === label(r) &&
    instance.description === marker(r) &&
    Array.isArray(instance.executor) &&
    instance.executor.length === 1 &&
    instance.executor[0] === ids[r]
  );
}
async function contextOf(r, id) {
  if (!uuid.test(id)) fail("invalid_local_receipt");
  const data = (await api("instance", "bpm/instance/" + id + "/get")).data;
  if (data?.__id !== id || !belongs(data, r))
    fail("instance_ownership_unverified");
  return data;
}
async function assignments(r) {
  const data = await api("tasks", "tasks/list", {
    from: 0,
    size: 2,
    closed: false,
    filter: { eq: [{ field: "__name" }, { const: label(r) }] },
  });
  const rows = list(data, "tasks");
  if (rows.some((row) => row.__name !== label(r)) || rows.length > 1)
    fail("unexpected_task_match");
  return rows;
}
async function inspect(r) {
  const p = await instances(r),
    t = await assignments(r);
  return {
    instances: p.length,
    tasks: t.length,
    attempt: !!read(r, "attempt"),
    receipt: !!read(r, "receipt"),
  };
}
async function ensure(r) {
  const prior = read(r, "receipt");
  if (prior) {
    await contextOf(r, prior.id);
    return { started: true, alreadyStarted: true };
  }
  if (read(r, "attempt")) fail("prior_attempt_reconcile_without_resend");
  const before = await inspect(r);
  if (before.instances || before.tasks) fail("baseline_conflict");
  // EEXIST means the other invocation owns the only send. Never remove this marker on error.
  writeOnce(r, "attempt", { at: new Date().toISOString(), before });
  const data = await api("run", "bpm/template/system/task/run", {
    context: {
      __name: label(r),
      executor: [ids[r]],
      end_date: new Date(Date.now() + 14 * 86400000).toISOString(),
      description: marker(r),
    },
  });
  const id = data.context?.__id;
  if (!uuid.test(id)) fail("run_accepted_reconcile_without_resend");
  writeOnce(r, "receipt", { id });
  return { started: true };
}
async function verify(r, emails) {
  let receipt = read(r, "receipt");
  if (!receipt) {
    if (!read(r, "attempt")) fail("missing_attempt");
    const rows = await instances(r);
    if (rows.length !== 1) fail("pending_reconciliation");
    const instance = await contextOf(r, rows[0].__id);
    writeOnce(r, "receipt", { id: instance.__id });
    receipt = { id: instance.__id };
  }
  await contextOf(r, receipt.id);
  const rows = await assignments(r);
  if (rows.length !== 1) fail("active_task_not_visible");
  const row = rows[0];
  if (!uuid.test(row.__id) || row.instance?.__id !== receipt.id)
    fail("task_instance_mismatch");
  const details = (await api("task", "tasks/" + row.__id + "/get")).data;
  if (
    !details ||
    details.__name !== label(r) ||
    details.__id !== row.__id ||
    details.instance?.__id !== receipt.id ||
    !Array.isArray(details.performers) ||
    details.performers.length !== 1 ||
    details.performers[0] !== ids[r] ||
    /closed|cancel|completed/i.test(details.state || "")
  )
    fail("assignment_unverified");
  const fixture = { email: emails[r], taskId: row.__id };
  const previous = read(r, "fixture");
  if (
    previous &&
    (previous.taskId !== fixture.taskId || previous.email !== fixture.email)
  )
    fail("fixture_changed");
  if (!previous) writeOnce(r, "fixture", fixture);
  return { verified: true };
}
async function stop(r) {
  const receipt = read(r, "receipt");
  if (!receipt || !read(r, "attempt")) fail("missing_receipt");
  await contextOf(r, receipt.id);
  writeOnce(r, "stop", { at: new Date().toISOString() });
  await api("interrupt", "bpm/instance/" + receipt.id + "/interrupt", {
    comment: "Завершение проверки " + task,
  });
  return { stopAccepted: true };
}
const mcp = new McpServer({
  name: "dev2-assignment-fixtures",
  version: "1.0.0",
});
mcp.tool(
  "dev2_assignment_fixture",
  "Two fixed system/task assignments to documented DEV2 simulation accounts.",
  {
    action: z.enum(["inspect", "ensure", "verify", "stop"]),
    role: z.enum(["lawyer", "corplawyer"]),
  },
  async ({ action, role }) => {
    try {
      const emails = await subjects();
      const result = await {
        inspect: () => inspect(role),
        ensure: () => ensure(role),
        verify: () => verify(role, emails),
        stop: () => stop(role),
      }[action]();
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      const code =
        err.code === "EEXIST"
          ? "another_attempt_owns_state"
          : /^[a-z_0-9]+$/.test(err.message)
            ? err.message
            : "verification_error";
      return { isError: true, content: [{ type: "text", text: code }] };
    }
  },
);
await mcp.connect(new StdioServerTransport());
