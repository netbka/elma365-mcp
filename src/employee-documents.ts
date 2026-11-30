#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dev2DocumentServer } from "./employee-document-tools.js";

try {
  const server = dev2DocumentServer({ environment: process.env.ELMA365_ENVIRONMENT ?? "",
    url: process.env.ELMA365_URL ?? "", userId: process.env.ELMA365_USER_ID ?? "",
    token: process.env.ELMA365_TOKEN ?? "" });
  await server.connect(new StdioServerTransport());
} catch {
  console.error("ELMA_DOCUMENT_START_FAILED");
  process.exitCode = 1;
}
