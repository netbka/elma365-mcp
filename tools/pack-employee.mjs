import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = resolve(process.argv[2] ?? root);
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Use npm run pack:employee -- [output-directory]");
const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
const stage = await mkdtemp(join(tmpdir(), "elma-employee-"));
try {
  await mkdir(join(stage, "dist"));
  await mkdir(target, { recursive: true });
  for (const name of ["employee.js", "employee-tools.js", "employee-documents.js", "employee-document-tools.js"]) {
    const js = await readFile(join(root, "dist", name), "utf8");
    await writeFile(
      join(stage, "dist", name),
      js.replace(/^\/\/# sourceMappingURL=.*$/m, "").replace(/\r\n/g, "\n"),
    );
  }
  await writeFile(
    join(stage, "LICENSE"),
    (await readFile(join(root, "LICENSE"), "utf8")).replace(/\r\n/g, "\n"),
  );
  await writeFile(
    join(stage, "package.json"),
    JSON.stringify(
      {
        name: "@svoi/elma365-employee-dev2-mcp",
        version: "0.4.0",
        private: true,
        type: "module",
        license: "MIT",
        main: "dist/employee.js",
        exports: { ".": "./dist/employee.js", "./dev2-documents": "./dist/employee-documents.js" },
        engines: { node: ">=22" },
        dependencies: Object.fromEntries(
          ["@modelcontextprotocol/sdk", "zod"].map((name) => [
            name,
            lock.packages["node_modules/" + name].version,
          ]),
        ),
      },
      null,
      2,
    ) + "\n",
  );
  execFileSync(process.execPath, [npmCli, "pack", "--ignore-scripts", "--pack-destination", target], {
    cwd: stage,
    stdio: "inherit",
  });
} finally {
  await rm(stage, { recursive: true, force: true });
}
