import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  formatContactSummary,
  formatNote,
  formatPipelineItem,
  formatTask,
  type LacrmClient,
} from "./lacrm.js";

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(err: unknown) {
  return {
    content: [
      { type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` },
    ],
    isError: true,
  };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

const dateOnly = (label: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must be a date in YYYY-MM-DD format`)
    .refine((v) => !Number.isNaN(Date.parse(v)), `${label} must be a real calendar date`)
    .describe(`${label} (YYYY-MM-DD)`);

const limit = (max: number, def: number) =>
  z.number().int().min(1).max(max).optional().describe(`Max results to return (1-${max}, default ${def})`);

const page = z
  .number()
  .int()
  .min(1)
  .max(1000)
  .optional()
  .describe("Page number for pagination (default 1); check the has-more note in the result");

export function createServer(client: LacrmClient): McpServer {
  const server = new McpServer({ name: "lacrm-mcp-demo", version: "0.1.0" });

  server.registerTool(
    "search_contacts",
    {
      description:
        "Search Less Annoying CRM contacts and companies by text (name, company, email, phone...), " +
        "or list recent records with no search terms. Start here to find the ContactId other tools need.",
      inputSchema: {
        searchTerms: z.string().min(1).max(200).optional().describe("Text to search for in record fields"),
        recordType: z.enum(["Contacts", "Companies"]).optional().describe("Limit to people or companies"),
        sortBy: z
          .enum(["Relevance", "FirstName", "LastName", "CompanyName", "DateCreated", "LastUpdate"])
          .optional()
          .describe("Sort field (default Relevance; use LastUpdate for recently touched records)"),
        limit: limit(50, 20),
        page,
      },
      annotations: READ_ONLY,
    },
    async ({ searchTerms, recordType, sortBy, limit: lim, page: pg }) => {
      try {
        const data = await client.searchContacts({ searchTerms, recordType, sortBy, limit: lim, page: pg });
        if (data.results.length === 0) return textResult("No matching contacts or companies found.");
        const header = `${data.results.length} record(s)${data.hasMoreResults ? " (more available — request the next page)" : ""}:`;
        return textResult(`${header}\n${data.results.map(formatContactSummary).join("\n")}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_contact",
    {
      description:
        "Get one contact or company record in full by ContactId, including custom fields " +
        "(fields are account-specific in Less Annoying CRM, so the raw record is returned).",
      inputSchema: {
        contactId: z.string().min(1).describe("The record's ContactId, from search_contacts"),
      },
      annotations: READ_ONLY,
    },
    async ({ contactId }) => {
      try {
        const contact = await client.getContact(contactId);
        return textResult(JSON.stringify(contact, null, 2));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_contact_notes",
    {
      description:
        "List notes attached to a contact, newest first. Useful for 'what did we last discuss with X?'",
      inputSchema: {
        contactId: z.string().min(1).describe("The record's ContactId, from search_contacts"),
        limit: limit(50, 20),
        page,
      },
      annotations: READ_ONLY,
    },
    async ({ contactId, limit: lim, page: pg }) => {
      try {
        const data = await client.listContactNotes(contactId, lim ?? 20, pg);
        if (data.results.length === 0) return textResult("No notes on this contact.");
        const header = `${data.results.length} note(s), newest first${data.hasMoreResults ? " (more available — request the next page)" : ""}:`;
        return textResult(`${header}\n${data.results.map(formatNote).join("\n")}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_tasks",
    {
      description:
        "List follow-up tasks due in a date range, earliest first. Defaults to incomplete tasks only. " +
        "Useful for 'what follow-ups do I owe this week?'",
      inputSchema: {
        startDate: dateOnly("startDate"),
        endDate: dateOnly("endDate"),
        completionStatus: z
          .enum(["Both", "Incomplete", "Complete"])
          .optional()
          .describe("Default Incomplete"),
        contactId: z
          .string()
          .min(1)
          .optional()
          .describe("Only tasks attached to this contact (all dates, per the API)"),
        limit: limit(100, 50),
        page,
      },
      annotations: READ_ONLY,
    },
    async ({ startDate, endDate, completionStatus, contactId, limit: lim, page: pg }) => {
      try {
        if (startDate > endDate) {
          return errorResult(new Error("startDate must be on or before endDate."));
        }
        const spanDays = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000;
        if (spanDays > 366) {
          return errorResult(new Error("Date range too large: keep it within 366 days."));
        }
        const data = await client.listTasks({
          startDate,
          endDate,
          completionStatus,
          contactId,
          limit: lim,
          page: pg,
        });
        if (data.results.length === 0) return textResult("No tasks match that range.");
        const header = `${data.results.length} task(s)${data.hasMoreResults ? " (more available — request the next page)" : ""}:`;
        return textResult(`${header}\n${data.results.map(formatTask).join("\n")}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_pipeline_items",
    {
      description:
        "List items in one pipeline grouped by status, with a per-status count summary. " +
        "Useful for 'where do my leads stand?' Requires the PipelineId.",
      inputSchema: {
        pipelineId: z.string().min(1).describe("The pipeline's PipelineId"),
        limit: limit(100, 50),
        page,
      },
      annotations: READ_ONLY,
    },
    async ({ pipelineId, limit: lim, page: pg }) => {
      try {
        const data = await client.listPipelineItems(pipelineId, lim ?? 50, pg);
        if (data.results.length === 0) return textResult("No items in this pipeline.");
        const byStatus = new Map<string, number>();
        for (const item of data.results) {
          const status =
            ((item.StatusMetaData as Record<string, unknown> | undefined)?.Name as string) ??
            String(item.StatusId ?? "Unknown");
          byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
        }
        const summary = [...byStatus.entries()].map(([s, n]) => `${s}: ${n}`).join(", ");
        const header =
          `${data.results.length} pipeline item(s)${data.hasMoreResults ? " (more available — request the next page)" : ""}. ` +
          `By status: ${summary}.`;
        return textResult(`${header}\n${data.results.map(formatPipelineItem).join("\n")}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
