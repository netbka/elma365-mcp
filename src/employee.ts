#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { employeeServer } from "./employee-tools.js";

try {
  const server = employeeServer({
    url: process.env.ELMA365_URL ?? "",
    token: process.env.ELMA365_TOKEN ?? "",
    userId: process.env.ELMA365_USER_ID ?? "",
  });
  await server.connect(new StdioServerTransport());
} catch {
  console.error("ELMA_EMPLOYEE_START_FAILED");
  process.exitCode = 1;
}
