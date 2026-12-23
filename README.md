# Less Annoying CRM MCP — read-only proof of concept

> **Unofficial demo.** An independent proof of concept, not a Less Annoying
> CRM product and not affiliated with Less Annoying CRM. It shows what an
> official LACRM MCP server could look like — and it already works.

Capsule CRM ships an official remote MCP server, so its users can ask Claude
or ChatGPT about contacts and pipelines without leaving the chat. Less
Annoying CRM users who want the same today have to hand their API key to a
third-party hosted server — for the most sensitive data a small business
owns: its customer list. This demo gives LACRM the same capability the safe
way: **read-only by construction, and your API key never leaves your
machine.**

*15 passing tests, MIT licensed. A founding-pilot offer to make this
LACRM's official server is at the [bottom](#from-demo-to-official-the-roadmap).*

## See it run (30 seconds, no account)

```bash
npm install && npm run demo
```

Real output from that command (mock fixture data):

```text
Less Annoying CRM MCP demo (mock data, read-only)

User: Find Ana in my CRM.
Assistant calls search_contacts({"searchTerms":"Ana"})
1 record(s):
- Ana Rivera (ContactId: demo-contact-1)
  Company: Rivera Landscaping
  Email: ana@riveralandscaping.example
  Phone: 555-0101
  Last updated: 2026-12-20T09:12:00-08:00

User: What did we last discuss with her?
Assistant calls list_contact_notes({"contactId":"demo-contact-1"})
2 note(s), newest first:
- [2026-12-20T09:12:00-08:00] Ana approved the spring cleanup quote. Send the contract after the holidays.
- [2026-12-10T11:00:00-08:00] Walked the property. Biggest concern is drainage near the back fence.

User: What follow-ups do I owe in the first week of January?
Assistant calls list_tasks({"startDate":"2027-01-01","endDate":"2027-01-07"})
2 task(s):
- Send contract to Ana Rivera — due 2027-01-06
  Contact: Ana Rivera
  Spring cleanup contract, agreed verbally on Dec 20.
- Follow up with Ben Okafor — due 2027-01-07
  Contact: Ben Okafor
  Check whether Brightpath wants the group-rate proposal.

User: Where do my sales leads stand?
Assistant calls list_pipeline_items({"pipelineId":"demo-pipeline-1"})
2 pipeline item(s). By status: Prospect: 1, Quote sent: 1.
- Ben Okafor — Prospect (last update 2026-12-18T16:45:00-08:00)
- Ana Rivera — Quote sent (last update 2026-12-20T09:12:00-08:00)
```

## Tools

All five tools are annotated `readOnlyHint: true` / `destructiveHint: false`.
The server can only invoke five read functions from LACRM's documented API v2
(verified against the official API docs, 2026-12-23): `GetContacts`,
`GetContact`, `GetNotes`, `GetTasks`, `GetPipelineItems`. The allowlist is
enforced in code — there is no path to a Create/Edit/Delete function.

| Tool | What it does |
| --- | --- |
| `search_contacts` | Search contacts/companies by text, or list recent records |
| `get_contact` | One record in full, including account-specific custom fields |
| `list_contact_notes` | Notes on a contact, newest first |
| `list_tasks` | Follow-up tasks due in a date range (incomplete by default) |
| `list_pipeline_items` | Items in a pipeline with a per-status count summary |

## Use it with your real Less Annoying CRM account

Requirements: Node.js 18+.

```bash
npm install
npm run build
```

1. In Less Annoying CRM, open **Settings → Programmer API** and create an
   API key. **Set its permission to read-only** — LACRM keys can be scoped
   to read / create / edit / delete, so a read-only key makes writes
   impossible even outside this server.
2. Pass it via environment variable — never commit it:

```bash
LACRM_API_KEY=<your-read-only-key> npm start
```

### Connect Claude Desktop

Add to `claude_desktop_config.json` (adjust the path):

```json
{
  "mcpServers": {
    "lacrm-demo": {
      "command": "node",
      "args": ["/absolute/path/to/lacrm-mcp-demo/dist/index.js"],
      "env": { "LACRM_API_KEY": "<your-read-only-key>" }
    }
  }
}
```

For mock mode, replace the env with `{ "LACRM_MOCK": "1" }` and ask about
"Ana".

### Connect Cursor

Add to `.cursor/mcp.json` with the same shape as above.

### Try asking

- "Find everyone at Rivera Landscaping in my CRM."
- "What did we last discuss with Ana, and what follow-ups do I owe her?"
- "What tasks are due this week? Which leads haven't moved in two weeks?"

Note: `list_pipeline_items` needs a `pipelineId` from your account;
the other four tools work without one.

## Security model

- **Read-only twice over.** This server only implements the five `Get*`
  functions above, from a hardcoded allowlist. And unlike most APIs, LACRM
  lets you scope the key itself to read-only — use that, and no client
  using the key can write, period.
- **Your key stays local.** Read from `LACRM_API_KEY`, sent only to
  `api.lessannoyingcrm.com` in the `Authorization` header (the documented
  scheme), never logged. Community hosted MCP servers ask users to hand
  this key to a third party; that trust gap is exactly what an official
  server with OAuth sign-in would close.
- **Failure behavior.** 15s request timeout; bounded retries (2, with
  backoff and `Retry-After` support) on `429`/`5xx`/network errors only —
  safe because every call is an idempotent read. LACRM's documented error
  shape (HTTP 400 with `ErrorCode`/`ErrorDescription`) is surfaced verbatim
  with a hint. LACRM does not publish a rate limit, so this client stays
  conservative: small pages (≤100), no polling.
- **Input validation.** Dates must be real `YYYY-MM-DD` dates, ranges are
  capped at 366 days, page sizes are bounded — all checked before any API
  call is made.

## From demo to official: the roadmap

| | This demo | Founding pilot | Official hosted version |
| --- | --- | --- | --- |
| Auth | Read-only API key in local config | Read-only key, documented setup | OAuth sign-in via LACRM's integration-partner program, per-user, revocable* |
| Permissions | Read-only by allowlist + key scope | Read-only, audited tool set | Read-only scopes enforced server-side* |
| Hosting | User's machine (stdio) | Packaged stdio release | Hosted remote endpoint, zero install |
| Distribution | Manual config JSON | MCP Registry + Smithery listing | Claude / ChatGPT connector directories |
| Maintenance | Snapshot | 3 months included | Spec updates, monitoring, support |

\* OAuth needs cooperation with LACRM's own auth system (integration-partner
registration); scope and timeline are agreed with the LACRM team before work
starts — no promises the API can't keep.

**Founding pilot — $590 fixed, 7 days, no hourly billing.** For the first
few SaaS teams: this demo hardened into a production-ready read-only server
(stdio package) that Less Annoying CRM can ship under its own name, Registry/Smithery
listing, setup docs for Claude and Cursor, and an acceptance checklist agreed
up front — paid 50% on start, 50% only after the checklist passes. Three
months of maintenance included, then $99/month, cancel anytime. The hosted
OAuth version (which is also what ChatGPT connectors require) is a second
phase, quoted fixed after a short scoping call (typically ~$1,490).

## Development

```bash
npm run demo    # mock-mode conversation, no account needed
npm test        # 15 unit tests (mock client + stubbed fetch)
npm run build   # TypeScript -> dist/
```

Layout: `src/lacrm.ts` (API client + mock + formatting), `src/tools.ts`
(MCP tool registration), `src/index.ts` (stdio entry), `scripts/demo.ts`,
`test/tools.test.ts`.

MIT licensed. Built by [Den](https://github.com/Yoran-Den).
