import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("DEV2 assignment is sent once, ownership checked, ambiguous send remains locked", async () => {
  const task = "dev2-personal-fixtures-20261130";
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-test-"));
  const cwd = path.join(base, task),
    dir = path.join(cwd, ".local", task);
  fs.mkdirSync(dir, { recursive: true });
  const historical = path.join(
    cwd,
    "docs/task-records/dev2-full-sim-20261109/harness",
  );
  fs.mkdirSync(historical, { recursive: true });
  const lawyer = randomUUID(),
    corp = randomUUID(),
    processId = randomUUID(),
    taskId = randomUUID();
  fs.writeFileSync(
    path.join(historical, "setup.mjs"),
    "export const U = {lawyer: '" + lawyer + "',corplawyer:'" + corp + "'};",
  );
  const preload = path.join(base, "fetch.mjs");
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
  const id='${processId}',tid='${taskId}',lawyer='${lawyer}',corp='${corp}';
  let created, interrupted=false;let count=0, second=0;
  const page=rows=>({result:{result:rows,total:rows.length},success:true});
  const item=()=>({__id:tid,__name:created.__name,instance:{__id:id},state:'in_progress',performers:[lawyer]});
  globalThis.fetch=async(endpoint,opts)=>{
    const u=new URL(endpoint);if(u.origin!=='https://dev2-elma.idfeurasia.pro'||opts.redirect!=='error') throw Error('invalid address');
    const body=JSON.parse(opts.body||'{}');const suffix=u.pathname.slice('/pub/v1/'.length);let data;
    if(suffix==='user/list') data=page([{__id:lawyer,__name:'СИМ-1109 Юрист',email:'a+first@example.test'},{__id:corp,__name:'СИМ-1109 КорпЮрист',email:'a+second@example.test'}]);
    else if(suffix==='bpm/instance/bytemplate/system/task/list'||suffix==='tasks/list'){
      const name=body.filter.eq[1].const;
      const selected=created&&created.__name===name;
      data=page(selected ? [suffix==='tasks/list'?item():created] : []);
    }else if(suffix==='bpm/template/system/task/run'){
      if(body.context.executor[0]===corp){second++;if(second>1)throw Error('duplicate');throw Error('connection lost');}
      if(++count>1)throw Error('duplicate');created={...body.context,__id:id};data={success:true,context:{__id:id}};
    }else if(suffix==='bpm/instance/'+id+'/get')data={success:true,data:fs.existsSync('foreign-owner')?{...created,executor:[corp]}:created};
    else if(suffix==='tasks/'+tid+'/get')data={success:true,data:item()};
    else if(suffix==='bpm/instance/'+id+'/interrupt'){if(interrupted)throw Error('duplicate stop');interrupted=true;data={success:true};}
    else throw Error('unexpected endpoint');
    return Response.json(data);
  };`,
  );
  const entry = fileURLToPath(
    new URL("../scripts/dev2-assignment-fixtures.mjs", import.meta.url),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", pathToFileURL(preload).href, entry],
    cwd,
    env: {
      ELMA365_TOKEN: "synthetic",
      ELMA365_DOMAIN: "dev2-elma.idfeurasia.pro",
      ELMA_TASK_ID: task,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "1" });
  const call = async (action, role = "lawyer") =>
    (
      await client.callTool({
        name: "dev2_assignment_fixture",
        arguments: { action, role },
      })
    ).content[0].text;
  try {
    await client.connect(transport);
    assert.deepEqual(JSON.parse(await call("inspect")), {
      instances: 0,
      tasks: 0,
      attempt: false,
      receipt: false,
    });
    assert.deepEqual(JSON.parse(await call("ensure")), { started: true });
    assert.deepEqual(JSON.parse(await call("ensure")), {
      started: true,
      alreadyStarted: true,
    });
    assert.deepEqual(JSON.parse(await call("verify")), { verified: true });
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "lawyer.fixture.json"))),
      { email: "a+first@example.test", taskId },
    );
    assert.equal(await call("ensure", "corplawyer"), "run_transport");
    assert.equal(
      await call("ensure", "corplawyer"),
      "prior_attempt_reconcile_without_resend",
    );
    fs.writeFileSync(path.join(cwd, "foreign-owner"), "");
    assert.equal(await call("stop"), "instance_ownership_unverified");
    fs.unlinkSync(path.join(cwd, "foreign-owner"));
    assert.deepEqual(JSON.parse(await call("stop")), { stopAccepted: true });
    assert.equal(await call("stop"), "another_attempt_owns_state");
  } finally {
    await client.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
