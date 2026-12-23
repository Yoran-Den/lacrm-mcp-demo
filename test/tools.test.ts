import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  LacrmApiClient,
  MockLacrmClient,
  READ_ONLY_FUNCTIONS,
  formatTask,
} from "../src/lacrm.js";
import { createServer } from "../src/tools.js";

async function connectedClient() {
  const server = createServer(new MockLacrmClient());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? "").join("\n");
}

test("registers exactly the five read-only tools, all annotated readOnlyHint", async () => {
  const client = await connectedClient();
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["get_contact", "list_contact_notes", "list_pipeline_items", "list_tasks", "search_contacts"],
  );
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be read-only`);
    assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must not be destructive`);
  }
});

test("function allowlist contains only Get* read functions", () => {
  for (const fn of READ_ONLY_FUNCTIONS) assert.match(fn, /^Get/);
});

test("search_contacts finds Ana with her ContactId", async () => {
  const client = await connectedClient();
  const text = textOf(
    await client.callTool({ name: "search_contacts", arguments: { searchTerms: "Ana" } }),
  );
  assert.match(text, /Ana Rivera \(ContactId: demo-contact-1\)/);
  assert.match(text, /Rivera Landscaping/);
});

test("search_contacts can limit to companies", async () => {
  const client = await connectedClient();
  const text = textOf(
    await client.callTool({ name: "search_contacts", arguments: { recordType: "Companies" } }),
  );
  assert.match(text, /Rivera Landscaping \(ContactId: demo-company-1\)/);
  assert.doesNotMatch(text, /Ben Okafor/);
});

test("list_contact_notes returns newest first", async () => {
  const client = await connectedClient();
  const text = textOf(
    await client.callTool({
      name: "list_contact_notes",
      arguments: { contactId: "demo-contact-1" },
    }),
  );
  assert.match(text, /2 note\(s\)/);
  assert.ok(text.indexOf("approved the spring cleanup") < text.indexOf("Walked the property"));
});

test("list_tasks defaults to incomplete tasks in range", async () => {
  const client = await connectedClient();
  const text = textOf(
    await client.callTool({
      name: "list_tasks",
      arguments: { startDate: "2027-01-01", endDate: "2027-01-07" },
    }),
  );
  assert.match(text, /2 task\(s\)/);
  assert.match(text, /Send contract to Ana Rivera/);
  assert.doesNotMatch(text, /holiday cards/);
});

test("list_pipeline_items summarizes counts by status", async () => {
  const client = await connectedClient();
  const text = textOf(
    await client.callTool({
      name: "list_pipeline_items",
      arguments: { pipelineId: "demo-pipeline-1" },
    }),
  );
  assert.match(text, /By status: Prospect: 1, Quote sent: 1/);
  assert.match(text, /Ana Rivera — Quote sent/);
});

test("invalid arguments are rejected by schema validation", async () => {
  const client = await connectedClient();
  const badLimit = await client.callTool({
    name: "search_contacts",
    arguments: { limit: 999 },
  });
  assert.equal(badLimit.isError, true);
  const badDate = await client.callTool({
    name: "list_tasks",
    arguments: { startDate: "next monday", endDate: "2027-01-07" },
  });
  assert.equal(badDate.isError, true);
});

test("reversed or oversized task date ranges are rejected before any API call", async () => {
  const client = await connectedClient();
  const reversed = await client.callTool({
    name: "list_tasks",
    arguments: { startDate: "2027-01-07", endDate: "2027-01-01" },
  });
  assert.equal(reversed.isError, true);
  assert.match(textOf(reversed), /startDate must be on or before endDate/);
  const huge = await client.callTool({
    name: "list_tasks",
    arguments: { startDate: "2026-01-01", endDate: "2027-06-01" },
  });
  assert.equal(huge.isError, true);
  assert.match(textOf(huge), /366 days/);
});

test("missing API key produces a clear, actionable error (no network call)", async () => {
  const saved = process.env.LACRM_API_KEY;
  delete process.env.LACRM_API_KEY;
  try {
    const noKey = new LacrmApiClient({
      fetchFn: async () => {
        throw new Error("fetch must not be called without a key");
      },
    });
    await assert.rejects(() => noKey.searchContacts(), /LACRM_API_KEY is not set/);
    await assert.rejects(() => noKey.searchContacts(), /READ-ONLY/);
  } finally {
    if (saved !== undefined) process.env.LACRM_API_KEY = saved;
  }
});

test("API client posts Function/Parameters with the raw key header (stubbed fetch)", async () => {
  const calls: Array<{ url: string; auth: string | null; method?: string; body: string }> = [];
  const stubFetch = (async (url: URL | string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      auth: new Headers(init?.headers).get("Authorization"),
      method: init?.method,
      body: String(init?.body),
    });
    return new Response(JSON.stringify({ Results: [], HasMoreResults: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const client = new LacrmApiClient({ apiKey: "test-key", fetchFn: stubFetch });
  await client.searchContacts({ searchTerms: "Ana", limit: 10 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://api.lessannoyingcrm.com/v2/");
  assert.equal(calls[0].auth, "test-key");
  const body = JSON.parse(calls[0].body);
  assert.equal(body.Function, "GetContacts");
  assert.equal(body.Parameters.SearchTerms, "Ana");
  assert.equal(body.Parameters.MaxNumberOfResults, 10);
});

test("HTTP 400 surfaces ErrorCode and fails fast with a hint, no retry", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ ErrorCode: "abc123", ErrorDescription: "Invalid ContactId" }),
      { status: 400 },
    );
  }) as typeof fetch;
  const client = new LacrmApiClient({ apiKey: "k", fetchFn: stubFetch, sleepFn: async () => {} });
  await assert.rejects(
    () => client.getContact("nope"),
    /400 on GetContact: ErrorCode abc123: Invalid ContactId.*read permission/s,
  );
  assert.equal(calls, 1);
});

test("429 is retried with backoff and then succeeds", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const stubFetch = (async () => {
    calls++;
    if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
    return new Response(JSON.stringify({ Results: [], HasMoreResults: false }), { status: 200 });
  }) as typeof fetch;
  const client = new LacrmApiClient({
    apiKey: "k",
    fetchFn: stubFetch,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
  });
  await client.listTasks({ startDate: "2027-01-01", endDate: "2027-01-07" });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test("persistent 5xx exhausts retries and explains itself", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response("oops", { status: 503 });
  }) as typeof fetch;
  const client = new LacrmApiClient({ apiKey: "k", fetchFn: stubFetch, sleepFn: async () => {} });
  await assert.rejects(
    () => client.listPipelineItems("p1"),
    /503 on GetPipelineItems.*already retried/s,
  );
  assert.equal(calls, 3);
});

test("formatTask marks completed tasks and truncates long descriptions", () => {
  const text = formatTask({
    Name: "Done thing",
    DueDate: "2026-12-15",
    IsCompleted: true,
    Description: "x".repeat(400),
  });
  assert.match(text, /\(completed\)/);
  assert.ok(text.length < 400);
});
