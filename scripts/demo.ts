/**
 * One-command demo: runs the server in mock mode and plays a realistic
 * assistant conversation against it. No LACRM account or API key needed.
 *   npm run demo
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockLacrmClient } from "../src/lacrm.js";
import { createServer } from "../src/tools.js";

const server = createServer(new MockLacrmClient());
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "demo", version: "0.1.0" });
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

async function ask(question: string, tool: string, args: Record<string, unknown>) {
  console.log(`\nUser: ${question}`);
  console.log(`Assistant calls ${tool}(${JSON.stringify(args)})`);
  const result = await client.callTool({ name: tool, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  console.log(content.map((c) => c.text ?? "").join("\n"));
}

console.log("Less Annoying CRM MCP demo (mock data, read-only)");
await ask("Find Ana in my CRM.", "search_contacts", { searchTerms: "Ana" });
await ask("What did we last discuss with her?", "list_contact_notes", {
  contactId: "demo-contact-1",
});
await ask("What follow-ups do I owe in the first week of January?", "list_tasks", {
  startDate: "2027-01-01",
  endDate: "2027-01-07",
});
await ask("Where do my sales leads stand?", "list_pipeline_items", {
  pipelineId: "demo-pipeline-1",
});
await client.close();
