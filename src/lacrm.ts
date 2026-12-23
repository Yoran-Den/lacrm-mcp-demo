/**
 * Minimal read-only client for the Less Annoying CRM (LACRM) API v2.
 *
 * Verified against LACRM's official API documentation, checked 2026-12-23:
 *   https://account.lessannoyingcrm.com/api_docs/v2/Getting_Started/Connect
 *   https://account.lessannoyingcrm.com/api_docs/v2/Core_Functions/Search
 *   https://account.lessannoyingcrm.com/api_docs/v2/Getting_Started/Tutorials
 *   https://account.lessannoyingcrm.com/api_docs/v2/Getting_Started/Debugging
 *
 * The API is function-style, not resource REST: every call is a POST to
 * https://api.lessannoyingcrm.com/v2/ with an Authorization header containing
 * only the API key, and a JSON body { "Function": ..., "Parameters": {...} }.
 * Individual key permissions can be restricted to read / create / edit /
 * delete in the Programmer API settings — this demo is designed for a
 * READ-ONLY key, so even a compromised config cannot write.
 * Errors come back as HTTP 400 with { ErrorCode, ErrorDescription }.
 * No rate limit is published in the official docs; this client stays
 * conservative (small pages, bounded retries with backoff on 429/5xx).
 *
 * Only read functions are implemented, from an allowlist:
 *   GetContacts, GetContact, GetNotes, GetTasks, GetPipelineItems
 * There is no code path that can invoke a Create/Edit/Delete function.
 */

export type JsonRecord = Record<string, unknown>;

export interface ListResult {
  results: JsonRecord[];
  hasMoreResults: boolean;
}

export interface SearchContactsParams {
  searchTerms?: string;
  recordType?: "Contacts" | "Companies";
  sortBy?: "Relevance" | "FirstName" | "LastName" | "CompanyName" | "DateCreated" | "LastUpdate";
  limit?: number;
  page?: number;
}

export interface ListTasksParams {
  startDate: string;
  endDate: string;
  completionStatus?: "Both" | "Incomplete" | "Complete";
  contactId?: string;
  limit?: number;
  page?: number;
}

export interface LacrmClient {
  searchContacts(params?: SearchContactsParams): Promise<ListResult>;
  getContact(contactId: string): Promise<JsonRecord>;
  listContactNotes(contactId: string, limit?: number, page?: number): Promise<ListResult>;
  listTasks(params: ListTasksParams): Promise<ListResult>;
  listPipelineItems(pipelineId: string, limit?: number, page?: number): Promise<ListResult>;
}

const API_URL = "https://api.lessannoyingcrm.com/v2/";

/** The complete set of LACRM functions this server may ever call. */
export const READ_ONLY_FUNCTIONS = [
  "GetContacts",
  "GetContact",
  "GetNotes",
  "GetTasks",
  "GetPipelineItems",
] as const;
type ReadOnlyFunction = (typeof READ_ONLY_FUNCTIONS)[number];

export class LacrmApiClient implements LacrmClient {
  private readonly apiKey: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(opts?: {
    apiKey?: string;
    fetchFn?: typeof fetch;
    sleepFn?: (ms: number) => Promise<void>;
    maxRetries?: number;
    timeoutMs?: number;
  }) {
    this.apiKey = opts?.apiKey ?? process.env.LACRM_API_KEY;
    this.fetchFn = opts?.fetchFn ?? fetch;
    this.sleepFn = opts?.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxRetries = opts?.maxRetries ?? 2;
    this.timeoutMs = opts?.timeoutMs ?? 15_000;
  }

  private async call(fn: ReadOnlyFunction, parameters: JsonRecord): Promise<JsonRecord> {
    if (!this.apiKey) {
      throw new Error(
        "LACRM_API_KEY is not set. In Less Annoying CRM, open Settings -> Programmer API, " +
          "create an API key with READ-ONLY permission, and pass it to this server via the " +
          "LACRM_API_KEY environment variable. To try the demo without an account, set LACRM_MOCK=1.",
      );
    }
    const cleanParams = Object.fromEntries(
      Object.entries(parameters).filter(([, v]) => v !== undefined),
    );

    // Bounded retries for transient failures only (429, 5xx, network,
    // timeout). Read functions are idempotent, so retrying is safe.
    // HTTP 400 carries LACRM's ErrorCode/ErrorDescription and fails fast.
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(API_URL, {
          method: "POST",
          headers: {
            Authorization: this.apiKey,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ Function: fn, Parameters: cleanParams }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const timedOut = err instanceof Error && err.name === "TimeoutError";
        lastError = new Error(
          timedOut
            ? `Less Annoying CRM API request timed out after ${this.timeoutMs}ms on ${fn}. Check your network connection and retry.`
            : `Could not reach the Less Annoying CRM API on ${fn} (${err instanceof Error ? err.message : String(err)}). Check your network connection.`,
        );
        if (attempt < this.maxRetries) {
          await this.sleepFn(500 * 2 ** attempt);
          continue;
        }
        throw lastError;
      }

      if (res.ok) return (await res.json()) as JsonRecord;

      const bodyText = (await res.text().catch(() => "")).slice(0, 500);
      let detail = bodyText;
      try {
        const parsed = JSON.parse(bodyText) as JsonRecord;
        const desc = parsed.ErrorDescription ?? parsed.ErrorDecription;
        if (parsed.ErrorCode || desc) {
          detail = `ErrorCode ${String(parsed.ErrorCode ?? "?")}: ${String(desc ?? "")}`;
        }
      } catch {
        /* keep raw body */
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const waitMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10_000)
            : 500 * 2 ** attempt;
        await this.sleepFn(waitMs);
        continue;
      }
      const hint =
        res.status === 400
          ? " Check the parameters and that your API key has read permission (Settings -> Programmer API). If it persists, LACRM support can look up the ErrorCode."
          : res.status === 401 || res.status === 403
            ? " Check that LACRM_API_KEY is correct, not deleted, and that API access is enabled for your account."
            : res.status === 429
              ? " LACRM does not publish a rate limit; this server already retried with backoff — wait a few seconds and try again."
              : res.status >= 500
                ? " This looks like a Less Annoying CRM-side error; this server already retried — try again in a minute."
                : "";
      throw new Error(`Less Annoying CRM API ${res.status} on ${fn}: ${detail}${hint}`);
    }
    throw lastError ?? new Error(`Less Annoying CRM API request failed on ${fn}`);
  }

  private toList(data: JsonRecord): ListResult {
    const results = Array.isArray(data.Results) ? (data.Results as JsonRecord[]) : [];
    return { results, hasMoreResults: data.HasMoreResults === true };
  }

  async searchContacts(params: SearchContactsParams = {}): Promise<ListResult> {
    return this.toList(
      await this.call("GetContacts", {
        SearchTerms: params.searchTerms,
        RecordTypeFilter: params.recordType,
        SortBy: params.sortBy,
        MaxNumberOfResults: params.limit ?? 20,
        Page: params.page,
      }),
    );
  }

  async getContact(contactId: string): Promise<JsonRecord> {
    const data = await this.call("GetContact", { ContactId: contactId });
    // Docs show the record fields at top level; tolerate a wrapped shape.
    const wrapped = data.Contact ?? data.Result;
    return (wrapped && typeof wrapped === "object" ? wrapped : data) as JsonRecord;
  }

  async listContactNotes(contactId: string, limit = 20, page?: number): Promise<ListResult> {
    return this.toList(
      await this.call("GetNotes", {
        ContactId: contactId,
        SortDirection: "Descending",
        MaxNumberOfResults: limit,
        Page: page,
      }),
    );
  }

  async listTasks(params: ListTasksParams): Promise<ListResult> {
    return this.toList(
      await this.call("GetTasks", {
        StartDate: params.startDate,
        EndDate: params.endDate,
        CompletionStatus: params.completionStatus ?? "Incomplete",
        ContactId: params.contactId,
        SortDirection: "Ascending",
        MaxNumberOfResults: params.limit ?? 50,
        Page: params.page,
      }),
    );
  }

  async listPipelineItems(pipelineId: string, limit = 50, page?: number): Promise<ListResult> {
    return this.toList(
      await this.call("GetPipelineItems", {
        PipelineId: pipelineId,
        SortBy: "Status",
        SortDirection: "Ascending",
        MaxNumberOfResults: limit,
        Page: page,
      }),
    );
  }
}

/** Fixture data shaped like the documented API responses; no account needed. */
export class MockLacrmClient implements LacrmClient {
  private readonly contacts: JsonRecord[] = [
    {
      ContactId: "demo-contact-1",
      FirstName: "Ana",
      LastName: "Rivera",
      CompanyName: "Rivera Landscaping",
      Email: [{ Text: "ana@riveralandscaping.example", Type: "Work" }],
      Phone: [{ Text: "555-0101", Type: "Work" }],
      DateCreated: "2026-11-02T15:04:00-08:00",
      LastUpdate: "2026-12-20T09:12:00-08:00",
    },
    {
      ContactId: "demo-contact-2",
      FirstName: "Ben",
      LastName: "Okafor",
      CompanyName: "Brightpath Tutoring",
      Email: [{ Text: "ben@brightpath.example", Type: "Work" }],
      Phone: [{ Text: "555-0102", Type: "Mobile" }],
      DateCreated: "2026-11-18T10:30:00-08:00",
      LastUpdate: "2026-12-18T16:45:00-08:00",
    },
    {
      ContactId: "demo-company-1",
      CompanyName: "Rivera Landscaping",
      IsCompany: true,
      DateCreated: "2026-11-02T15:00:00-08:00",
      LastUpdate: "2026-12-20T09:12:00-08:00",
    },
  ];

  private readonly notes: JsonRecord[] = [
    {
      NoteId: "demo-note-2",
      ContactId: "demo-contact-1",
      DateCreated: "2026-12-20T09:12:00-08:00",
      Note: "Ana approved the spring cleanup quote. Send the contract after the holidays.",
      ContactMetaData: { Name: "Ana Rivera" },
    },
    {
      NoteId: "demo-note-1",
      ContactId: "demo-contact-1",
      DateCreated: "2026-12-10T11:00:00-08:00",
      Note: "Walked the property. Biggest concern is drainage near the back fence.",
      ContactMetaData: { Name: "Ana Rivera" },
    },
  ];

  private readonly tasks: JsonRecord[] = [
    {
      TaskId: "demo-task-1",
      Name: "Send contract to Ana Rivera",
      DueDate: "2027-01-06",
      Description: "Spring cleanup contract, agreed verbally on Dec 20.",
      ContactId: "demo-contact-1",
      IsCompleted: false,
      ContactMetaData: { Name: "Ana Rivera" },
    },
    {
      TaskId: "demo-task-2",
      Name: "Follow up with Ben Okafor",
      DueDate: "2027-01-07",
      Description: "Check whether Brightpath wants the group-rate proposal.",
      ContactId: "demo-contact-2",
      IsCompleted: false,
      ContactMetaData: { Name: "Ben Okafor" },
    },
    {
      TaskId: "demo-task-3",
      Name: "Mail holiday cards",
      DueDate: "2026-12-15",
      Description: "",
      IsCompleted: true,
    },
  ];

  private readonly pipelineItems: JsonRecord[] = [
    {
      PipelineItemId: "demo-item-1",
      PipelineId: "demo-pipeline-1",
      StatusId: "demo-status-prospect",
      ContactId: "demo-contact-2",
      LastUpdate: "2026-12-18T16:45:00-08:00",
      PipelineMetaData: { Name: "Sales Leads" },
      StatusMetaData: { Name: "Prospect" },
      ContactMetaData: { Name: "Ben Okafor" },
    },
    {
      PipelineItemId: "demo-item-2",
      PipelineId: "demo-pipeline-1",
      StatusId: "demo-status-quoted",
      ContactId: "demo-contact-1",
      LastUpdate: "2026-12-20T09:12:00-08:00",
      PipelineMetaData: { Name: "Sales Leads" },
      StatusMetaData: { Name: "Quote sent" },
      ContactMetaData: { Name: "Ana Rivera" },
    },
  ];

  private page(rows: JsonRecord[], limit: number, page = 1): ListResult {
    const start = (page - 1) * limit;
    return {
      results: rows.slice(start, start + limit),
      hasMoreResults: start + limit < rows.length,
    };
  }

  async searchContacts(params: SearchContactsParams = {}): Promise<ListResult> {
    let rows = [...this.contacts];
    if (params.recordType === "Companies") rows = rows.filter((r) => r.IsCompany === true);
    if (params.recordType === "Contacts") rows = rows.filter((r) => r.IsCompany !== true);
    if (params.searchTerms) {
      const needle = params.searchTerms.toLowerCase();
      rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(needle));
    }
    return this.page(rows, params.limit ?? 20, params.page);
  }

  async getContact(contactId: string): Promise<JsonRecord> {
    const contact = this.contacts.find((c) => c.ContactId === contactId);
    if (!contact) throw new Error(`Contact not found: ${contactId} (mock data)`);
    return contact;
  }

  async listContactNotes(contactId: string, limit = 20, page?: number): Promise<ListResult> {
    await this.getContact(contactId);
    return this.page(
      this.notes.filter((n) => n.ContactId === contactId),
      limit,
      page,
    );
  }

  async listTasks(params: ListTasksParams): Promise<ListResult> {
    let rows = this.tasks.filter(
      (t) => String(t.DueDate) >= params.startDate && String(t.DueDate) <= params.endDate,
    );
    const status = params.completionStatus ?? "Incomplete";
    if (status === "Incomplete") rows = rows.filter((t) => t.IsCompleted !== true);
    if (status === "Complete") rows = rows.filter((t) => t.IsCompleted === true);
    if (params.contactId) rows = this.tasks.filter((t) => t.ContactId === params.contactId);
    rows.sort((a, b) => String(a.DueDate).localeCompare(String(b.DueDate)));
    return this.page(rows, params.limit ?? 50, params.page);
  }

  async listPipelineItems(pipelineId: string, limit = 50, page?: number): Promise<ListResult> {
    const rows = this.pipelineItems.filter((i) => i.PipelineId === pipelineId);
    if (rows.length === 0) throw new Error(`Pipeline not found or empty: ${pipelineId} (mock data)`);
    return this.page(rows, limit, page);
  }
}

export function createClientFromEnv(): LacrmClient {
  return process.env.LACRM_MOCK === "1" ? new MockLacrmClient() : new LacrmApiClient();
}

/* ---------- compact, model-friendly rendering ---------- */

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function firstText(v: unknown): string | undefined {
  if (typeof v === "string") return str(v);
  if (Array.isArray(v) && v.length > 0) {
    const first = v[0] as JsonRecord;
    return str(first?.Text) ?? str(first?.Value);
  }
  return undefined;
}

export function contactName(c: JsonRecord): string {
  const full = [str(c.FirstName), str(c.LastName)].filter(Boolean).join(" ");
  return str(c.Name) ?? (full || undefined) ?? str(c.CompanyName) ?? "(unnamed record)";
}

export function formatContactSummary(c: JsonRecord): string {
  const parts = [`- ${contactName(c)} (ContactId: ${String(c.ContactId ?? "?")})`];
  const company = str(c.CompanyName);
  if (company && company !== contactName(c)) parts.push(`  Company: ${company}`);
  const email = firstText(c.Email);
  if (email) parts.push(`  Email: ${email}`);
  const phone = firstText(c.Phone);
  if (phone) parts.push(`  Phone: ${phone}`);
  const updated = str(c.LastUpdate);
  if (updated) parts.push(`  Last updated: ${updated}`);
  return parts.join("\n");
}

export function formatNote(n: JsonRecord): string {
  const when = str(n.DateDisplayedInHistory) ?? str(n.DateCreated) ?? "";
  const text = str(n.Note) ?? "(empty note)";
  return `- [${when}] ${text.length > 500 ? `${text.slice(0, 500)}…` : text}`;
}

export function formatTask(t: JsonRecord): string {
  const contact = (t.ContactMetaData as JsonRecord | undefined)?.Name;
  const lines = [
    `- ${str(t.Name) ?? "(untitled task)"} — due ${String(t.DueDate ?? "?")}${t.IsCompleted === true ? " (completed)" : ""}`,
  ];
  if (typeof contact === "string" && contact) lines.push(`  Contact: ${contact}`);
  const desc = str(t.Description);
  if (desc) lines.push(`  ${desc.length > 300 ? `${desc.slice(0, 300)}…` : desc}`);
  return lines.join("\n");
}

export function formatPipelineItem(i: JsonRecord): string {
  const contact = (i.ContactMetaData as JsonRecord | undefined)?.Name;
  const status = (i.StatusMetaData as JsonRecord | undefined)?.Name;
  const updated = str(i.LastUpdate);
  return `- ${typeof contact === "string" && contact ? contact : String(i.ContactId ?? "?")} — ${typeof status === "string" && status ? status : String(i.StatusId ?? "?")}${updated ? ` (last update ${updated})` : ""}`;
}
