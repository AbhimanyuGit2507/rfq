# Counterdesk — Engineering Build Handoff

**Audience:** the senior engineer who leads the development team.
**Purpose:** everything needed to build Counterdesk end to end: what each part does, how it is built, in what order, and how to know it is done.
**Status:** pre-build. No paying customers. The existing `QuotebotERP` repository is the starting point.
**Date:** 16 December 2026.

> "Counterdesk" is the working product name. It has not been cleared for trademark or domain. Do not hard-code it in package names, database names or URLs; use a single `PRODUCT_NAME` constant and neutral internal identifiers (`cd_`, `counterdesk-*` is fine for repos).

---

## Table of contents

1. [How to use this document](#1-how-to-use-this-document)
2. [The product in one page](#2-the-product-in-one-page)
3. [Engineering principles](#3-engineering-principles)
4. [Architecture decision records](#4-architecture-decision-records)
5. [Scope by phase](#5-scope-by-phase)
6. [System architecture](#6-system-architecture)
7. [Repository, tooling and environments](#7-repository-tooling-and-environments)
8. [Data model and tenancy](#8-data-model-and-tenancy)
9. [Authentication, sessions and permissions](#9-authentication-sessions-and-permissions)
10. [Pipeline, jobs and state machines](#10-pipeline-jobs-and-state-machines)
11. [Intake](#11-intake)
12. [Document understanding and the sidecar](#12-document-understanding-and-the-sidecar)
13. [Catalog, enrichment and vertical packs](#13-catalog-enrichment-and-vertical-packs)
14. [Matching engine](#14-matching-engine)
15. [Pricing, units and the rule engine](#15-pricing-units-and-the-rule-engine)
16. [Quotations, versions, PDFs and sending](#16-quotations-versions-pdfs-and-sending)
17. [ERP integration](#17-erp-integration)
18. [Order Desk](#18-order-desk)
19. [Follow-ups](#19-follow-ups)
20. [Source Desk (vendor requests)](#20-source-desk-vendor-requests)
21. [Insights and reports](#21-insights-and-reports)
22. [Copilot](#22-copilot)
23. [Admin, audit, metering, billing, export and deletion](#23-admin-audit-metering-billing-export-and-deletion)
24. [Front end](#24-front-end)
25. [API specification](#25-api-specification)
26. [Language model layer and evaluation](#26-language-model-layer-and-evaluation)
27. [Security and compliance](#27-security-and-compliance)
28. [Observability and operations](#28-observability-and-operations)
29. [Testing strategy](#29-testing-strategy)
30. [Performance and reliability targets](#30-performance-and-reliability-targets)
31. [Execution plan](#31-execution-plan)
32. [Technical risk register](#32-technical-risk-register)
33. [Open questions and unverified facts](#33-open-questions-and-unverified-facts)
34. [Glossary](#34-glossary)
35. [Appendices](#35-appendices)

---

## 1. How to use this document

- **Sections 2–5** say what is being built and the decisions already taken. Read them first; do not reopen an ADR without a written reason.
- **Sections 6–30** are the specification. Each section states behaviour, data, interfaces and edge cases. Where a section says *"must"*, a test should exist for it.
- **Section 31** is the execution plan: phases, milestones, work packages and acceptance criteria. Use it to cut tickets.
- **Sections 32–33** list what can go wrong and what is not yet known. Several facts here come from vendor documentation or third-party reporting; anything marked *Unverified* must be confirmed before code depends on it.

### Labels used

| Label | Meaning |
| --- | --- |
| **Must** | Required behaviour; cover with a test |
| **Should** | Strong default; deviate only with a recorded reason |
| **Verified** | Confirmed from vendor or public sources on 16 Dec 2026 |
| **Spec** | From the product specification; not independently checked |
| **Unverified** | Plausible, not confirmed; confirm before relying on it |
| **Assumption** | A working number to replace with measurement |

### What changed in review

This document folds in two rounds of external technical review. Every accepted point is recorded as an ADR in section 4 with its reason. Points that were partly wrong were corrected before being adopted — in particular ADR-003 (the original "SECURITY DEFINER over forced-RLS tables" fix would itself return no rows; see 8.3).

---

## 2. The product in one page

**What it is.** A sell-side quote-to-order desk that sits on top of a wholesale distributor's existing ERP. It reads the messy requests buyers send (emails, multi-sheet Excel bills of material, digital and scanned PDFs, phone photos, later WhatsApp), matches every line to the distributor's own SKU and unit, prices it with the customer's prices and rules, flags problems, and gives an inside sales rep a fast review screen. After approval it produces a branded quote and, once an ERP is connected, writes a draft quote or sales order back to the ERP exactly once.

**Who uses it.** Inside sales reps (daily), sales managers (approvals, reports), an admin (setup, rules), the owner (results). Buyers and vendors never log in; they only receive documents.

**First market.** US distributors and stock manufacturers of roughly $8M–$40M revenue on QuickBooks Desktop Enterprise, NetSuite or Odoo, starting with one vertical (industrial MRO, fasteners or packaging — to be confirmed by discovery calls).

**The promise.** Every buyer request answered in minutes, at the distributor's own prices, with nothing sent or written that a person has not approved.

**What it is not.**
- Not an ERP. Accounting, tax ledgers, receiving and warehouse operations stay in the customer's ERP.
- Not a browser extension.
- Not a custom fabrication estimator (no CAD, tolerances or routings).
- Not an autonomous sender. Through phase 3, nothing reaches a buyer or the ERP without human approval.

**Modules.**

| Module | One line | First phase |
| --- | --- | --- |
| Quote Desk | Intake → understand → match → price → review → branded quote | 1 |
| ERP Sync | Shadow index, live price/stock/credit, write-back | 2 |
| Order Desk | Buyer PO → comparison with quote → sales order | 2 |
| Follow-up | Day 3/7/14 follow-ups that stop on reply | 2 |
| Insights | Turnaround, win rate, margin, accuracy, workload | 2 |
| Source Desk | Vendor requests for non-stock lines, reply parsing, markup, merge | 3 |
| Copilot | Questions and guarded actions over the shadow data | 4 |
| Admin | Users, roles, mailboxes, thresholds, audit, metering, billing, export | 1 onward |

---

## 3. Engineering principles

| # | Principle | What it means in code |
| --- | --- | --- |
| P1 | One service, not many | A NestJS modular monolith plus one Python sidecar. No microservices. Module boundaries are enforced by lint rules, not network hops. |
| P2 | One pipeline with stored contracts | Six stages run as queued jobs. Every stage's input and output is a typed contract and is persisted, so any request can be inspected and replayed from any stage. |
| P3 | Replayable and idempotent | Every job can run twice with the same end state. Every external write carries an idempotency key and is checked before retry. |
| P4 | Deterministic money | Prices, conversions, totals, margins and rules are pure functions over decimals in one package. No language model ever produces a number that reaches a quote. |
| P5 | Isolation in the database | Forced row-level security enforces tenancy even when application code forgets a filter. |
| P6 | The ERP is authoritative | The local copy exists for search. Live values and ERP validation win every disagreement. |
| P7 | Measure before tuning | A labelled golden set scores every change to prompts, parsing or matching. CI fails on regression. |
| P8 | Snapshot what was sent | A sent quote never changes, whatever happens to the catalog later. |
| P9 | Build to signed demand | No connector, channel or vertical pack without a customer who needs it. |
| P10 | Boring tech, fewer moving parts | Prefer PostgreSQL features over another datastore; prefer one more column over one more service. |

---

## 4. Architecture decision records

Each ADR is binding. To change one, write a new ADR that supersedes it.

| ID | Decision | Reason | Source |
| --- | --- | --- | --- |
| ADR-001 | Modular monolith in NestJS (TypeScript) + one FastAPI sidecar (Python 3.12) | Small team, one deploy; Python has the best spreadsheet/PDF libraries | Spec |
| ADR-002 | PostgreSQL 16+ is the only datastore of record; `pg_trgm`, full-text search and `pgvector` ≥ 0.8 inside it; Redis only for queues, locks and socket fan-out | One store for transactions and search; Redis loss must never lose data | Spec + review |
| ADR-003 | Tenant tables live in schema `public` with **enabled and forced** row-level security. Pre-tenant lookups (login, inbound routing, webhooks, scheduler) use a separate `platform` schema **without** RLS, reachable by the app role only through narrow `SECURITY DEFINER` functions or minimal grants | Forced RLS on `users`/`mailboxes` deadlocks login and inbound mail. A definer function owned by the table owner does **not** escape forced RLS, so the lookups must target non-RLS tables | Review round 2, corrected (8.3) |
| ADR-004 | All tenant-scoped work runs inside `withTenant(tenantId, tx => …)`, an interactive transaction whose first statement is `set_config('app.tenant_id', $1, true)` | Transaction-local settings cannot leak across pooled connections | Review round 1 |
| ADR-005 | BullMQ is the only queue library. Legacy Bull is deleted in M0; any legacy job worth keeping is ported to BullMQ | Two queue libraries in one process waste memory and invite bugs | Review round 2 |
| ADR-006 | Phase 1 runs **one** Node process (API + sockets + workers) in one container, replica count pinned to 1. The sidecar is a separate container. Socket fan-out via the Redis adapter arrives with multi-process deploy in phase 2 | Live events work without an adapter only in a single process | Review round 1 |
| ADR-007 | Quote PDFs are rendered in the **sidecar** with Jinja2 + WeasyPrint, never with headless Chromium in the Node process | A Chromium memory spike would kill the single phase-1 process with all sockets and jobs | Review round 2 |
| ADR-008 | Money and quantities cross every boundary (DB ↔ code ↔ JSON ↔ UI) as decimal strings; `NUMERIC(18,6)` in the DB, `Decimal.js` in code | No floating-point error anywhere | Spec |
| ADR-009 | Spreadsheet and table rows are read by code. A model only maps columns. Free text is the only case where a model extracts lines | Avoids dropped or invented lines on 300-row files; one small model call | Build plan |
| ADR-010 | Phase 1 reads scans and photos with a vision-capable model from the approved providers when a page has almost no extractable text. Layout OCR with coordinates (for highlighting) is phase 2 | Scans must not fail the pilot's accuracy gate | Review round 1 |
| ADR-011 | No HNSW index in the first catalog migration. Vector search is an exact scan inside the tenant. Add HNSW with `hnsw.iterative_scan` only when measured p95 breaches target | A global ANN index filtered by tenant under-fills results; an existing index will be chosen by the planner | Review round 2 |
| ADR-012 | Retrieval filters (attributes, ranges) are applied **inside** each candidate query, in tiers, never after a LIMIT | Post-limit filtering discards the right SKU in dense catalogs | Review round 2 |
| ADR-013 | Quote versions are immutable once submitted; lines carry snapshots of SKU, description, unit, conversion factor, cost and price | ERP edits must never rewrite historical quotes | Review round 2 |
| ADR-014 | Primary send path: rep replies to the buyer in their own mail client using **Copy reply** + **Download PDF**. A `.eml` draft is optional and enabled per mail client only after testing | Keeps the thread with zero mail-client risk; `.eml` behaviour varies by client | Review rounds 1–2 |
| ADR-015 | Intake address per tenant; customers add a **redirect** rule (not forward) from their shared mailbox | Redirect preserves sender, Message-ID and thread headers | Review round 1 |
| ADR-016 | Billing unit: one *document unit* = one inbound request or PO of up to 50 lines; longer documents count one unit per 50 lines or part thereof | Model cost scales with lines, not documents | Review round 1 |
| ADR-017 | At most two model providers, each under zero-data-retention terms, behind one internal interface | Data protection and swap-ability | Product review |
| ADR-018 | Intuit sync is webhook + change-data-capture only; no timed polling. Silver tier before the first paid Intuit tenant; alert at 70% of the read allowance | Reads are metered and shared across all tenants | Verified + review |
| ADR-019 | Every ERP write: idempotency key → dry run → look for existing document by reference → write → verify. On timeout, look again before any retry | Several ERPs, including QuickBooks Desktop, have no native idempotency | Product review |
| ADR-020 | Restructure the repository incrementally: keep `backend/` and `frontend/`, add workspace `packages/` for `contracts`, `pricing`, `connectors`, `eval`. A full `apps/*` move is optional and never blocks a milestone | Protects the first milestones from a big-bang refactor | Review round 2 |
| ADR-021 | Connectors are built only against a signed customer on that ERP | Each connector is weeks of work and permanent support | Product review |
| ADR-022 | The customer's ERP stays the system of record. Counterdesk never posts accounting entries | Product definition | Spec |

---

## 5. Scope by phase

Timeline is not the constraint; sequence is. Each phase ends at a commercial gate.

| Phase | Name | Delivers | Gate to leave |
| --- | --- | --- | --- |
| 0 | Discovery and data | 30 distributor calls, real data, legal, decisions, repo audit | Vertical and ERP confirmed; golden set of ≥50 labelled requests; 3 pilot candidates |
| 1 | Pilot product (M0–M5) | Intake by redirect address and upload, parsing incl. scans, matching, pricing on CSV data, workbench, approvals, branded PDF, copy-reply send, export | 3 paid pilots live; line accuracy > 90% on real requests |
| 2 | ERP and revenue loop (M6–M10) | QuickBooks Desktop connector, live price/stock/credit, write-back, Order Desk, follow-ups, Microsoft 365 mailbox, layout OCR, reports, SSO, billing, multi-process deploy, second connector | Pilots on annual contracts; onboarding < 7 days |
| 3 | Moat and reach (M11–M15) | Source Desk, substitutes, multi-warehouse, Gmail, WhatsApp, SMS, partner console, further connectors, SOC 2 Type I | Target MRR; 2 reseller partners active |
| 4 | Expansion (M16+) | Copilot, more vertical packs, region packs, buyer quote link, SOC 2 Type II | Expansion revenue per account |

**Explicitly out of scope at every phase:** accounting, inventory valuation, receiving, warehouse picking, carrier rate shopping (freight stays a flat or percentage line), CAD-based estimating, autonomous sending without approval.


---

## 6. System architecture

### 6.1 Components

```mermaid
flowchart LR
  subgraph Outside
    B[Buyer email / files]
    MS[Microsoft 365 / Gmail - phase 2-3]
    WA[WhatsApp / SMS - phase 3]
    ERP[(Customer ERP)]
    LLM[[Model providers x2]]
  end
  subgraph Counterdesk
    IN[Inbound mail provider webhook]
    API[NestJS process: API + sockets + workers]
    SC[Python sidecar: parse, scan render, PDF]
    PG[(PostgreSQL: platform + tenant schemas)]
    RD[(Redis: queues, locks, socket fan-out)]
    S3[(Object storage)]
    WEB[React workbench]
  end
  B --> IN --> API
  MS --> API
  WA --> API
  API <--> PG
  API <--> RD
  API <--> S3
  API <--> SC
  SC <--> S3
  API <--> LLM
  API <--> ERP
  WEB <--> API
```

### 6.2 Process topology by phase

| Unit | Phase 1 | Phase 2 onward |
| --- | --- | --- |
| Node process | One container, one process: HTTP API, Socket.IO, BullMQ workers. Replicas pinned to 1 | Separate `api` and `worker` deployments from the same image (`MODE=api` or `MODE=worker`), each scalable |
| Socket fan-out | In-process | `@socket.io/redis-adapter`; workers publish through a Redis emitter |
| Sidecar | 1 container, private network, memory limit set | 1+ containers, autoscaled on queue depth of `parse` / `render` |
| PostgreSQL | Managed, PITR, daily backups | Same; read replica for reports when needed |
| Redis | Managed, persistence on (AOF) for queue safety | Same |
| Object storage | One private bucket per environment, versioning on | Same; lifecycle rules per retention policy |
| Web | Static build on a CDN | Same |

**Must:** the phase-1 deploy configuration hard-codes `replicas: 1` for the Node process and the start-up check refuses to boot a second instance against the same Redis (a Redis lock `cd:singleton` with TTL and heartbeat). Remove the guard in the same change that installs the Redis adapter.

### 6.3 The three data planes

| Plane | What | Rule |
| --- | --- | --- |
| A. Shadow index | Items, specs, units, customers, contacts, ship-tos, vendors, price levels, aliases, history in PostgreSQL | All search and drafting reads here. p95 < 150 ms per line lookup |
| B. Live pass-through | One batched ERP call per draft for price, stock and credit; also on "Refresh live" | Only after matching; per-tenant lock; never per line |
| C. Deterministic math and write-back | `pricing` package; dry run; idempotent write | No model involvement |

### 6.4 End-to-end request sequence (phase 2 shape)

```mermaid
sequenceDiagram
  participant Buyer
  participant Inbound as Inbound webhook
  participant Q as Queue (BullMQ)
  participant W as Workers
  participant SC as Sidecar
  participant M as Models
  participant DB as PostgreSQL
  participant ERP
  participant Rep as Rep (workbench)
  Buyer->>Inbound: email + attachments (via redirect rule)
  Inbound->>DB: resolve tenant via platform.intake_routes
  Inbound->>Q: intake.receive
  Q->>W: store message, files, fingerprints
  W->>M: classify / split
  W->>SC: parse attachments (tables, text, scan pages)
  W->>M: map columns / extract free text / read scans
  W->>DB: rfq_lines, customer resolution
  W->>DB: match (exact, alias, tiered retrieval)
  W->>M: rerank unresolved lines (batched)
  W->>ERP: one batched live price/stock/credit call
  W->>DB: draft quote version + exceptions
  W-->>Rep: socket rfq.new
  Rep->>DB: edits (recomputed server-side), submit/approve
  Rep->>SC: render PDF (via API)
  Rep->>Buyer: reply from own mail client with PDF
  W->>ERP: dry run, lookup by reference, write once
```

---

## 7. Repository, tooling and environments

### 7.1 Layout (incremental, per ADR-020)

```text
counterdesk/                      (existing QuotebotERP repo, renamed later)
  backend/                        NestJS app; MODE=api|worker|all
    src/modules/...               see 7.2
  frontend/                       React app (existing build until M6, then Vite)
  sidecar/                        FastAPI service (existing item-intelligence-service, renamed)
  packages/
    contracts/                    Zod schemas + inferred types: stage contracts, job payloads, API DTOs, socket events
    pricing/                      Pure decimal functions; zero I/O imports
    connectors/                   ErpConnector interface + one folder per ERP + shared test suite
    eval/                         Golden-set runner, scorers, report generator
    vertical-packs/               YAML packs + loader + validator
  prisma/
    schema.prisma
    migrations/                   Prisma migrations + hand-written SQL migrations
    protected-objects.txt         Objects CI must never see dropped (8.7)
  infra/                          docker-compose, deploy manifests
  docs/adr/                       One file per ADR
  docs/runbooks/
  golden/                         Golden set (encrypted at rest; never in public CI logs)
```

Workspaces: npm/pnpm workspaces for TypeScript; `uv` or `pip-tools` lock file for the sidecar.

### 7.2 Backend modules and boundaries

| Module | Owns | May depend on |
| --- | --- | --- |
| `platform` | Platform-schema access: login lookup, intake routes, external routes, tenant registry | — |
| `auth`, `users` | Sessions, password hashing, roles, invitations | `platform` |
| `tenancy` | `withTenant`, tenant settings, thresholds | — |
| `storage` | Presigned URLs, put/get, hashing | — |
| `llm` | Provider clients, prompt registry, schema validation, fallback, cost logging | `contracts` |
| `intake` | Channel adapters, normalised message, fingerprints, threading | `storage`, `platform` |
| `understanding` | Classification, splitting, sidecar calls, column mapping, extraction, scan reading | `llm`, `storage` |
| `customers` | Customers, contacts, ship-tos, sender resolution | — |
| `catalog` | Imports, enrichment, embeddings, unit codes | `llm`, `vertical-packs` |
| `matching` | Cascade, retrieval SQL, rerank, confidence, aliases | `catalog`, `llm` |
| `pricing` | Wraps `packages/pricing` with tenant data | `erp` (live snapshot) |
| `rules` | Exception evaluation and storage | `pricing` |
| `quotations` | Quotes, versions, edits, approvals, PDF requests, send helpers | `pricing`, `rules`, `storage` |
| `orders` | Inbound POs, comparison, sales-order requests | `quotations`, `matching` |
| `followups` | Cadences | `quotations` |
| `sourcing` | Vendor requests, replies, merge | `quotations`, `llm` |
| `erp` | Connector registry, credentials, sync, live calls, write-back, locks | `connectors` |
| `events` | Socket gateway, rooms | — |
| `audit`, `metering`, `billing` | Append-only log, usage units, plan enforcement | — |
| `reports` | Read models and metrics | — |
| `admin` | Health, failed jobs, replay, support tools | all (read) |

**Lint-enforced rules (eslint `no-restricted-imports` + dependency-cruiser):**
- Only `llm` imports provider SDKs.
- Only `erp` imports `packages/connectors`.
- Only `catalog` and `matching` contain raw search SQL.
- `packages/pricing` imports nothing that does I/O (no `fs`, `net`, Prisma, HTTP).
- Modules under tenant scope never import the global `PrismaClient`; they receive `tx`.
- Tenant ID is never read from request bodies, query strings or socket payloads.

### 7.3 Toolchain

| Concern | Choice |
| --- | --- |
| Node | Current LTS; TypeScript strict mode; `noUncheckedIndexedAccess` on |
| Framework | NestJS 11 (Spec version; confirm against repo) |
| ORM | Prisma 7 with the `pg` driver adapter (Spec version; confirm) |
| Queue | BullMQ via `@nestjs/bullmq` |
| Validation | Zod everywhere; `nestjs-zod` or a custom pipe for DTOs |
| Decimal | `decimal.js` |
| Tests | Vitest or Jest (keep what the repo uses); Testcontainers for PostgreSQL/Redis; Playwright for browser; pytest for sidecar |
| Lint/format | ESLint + Prettier; Ruff + mypy for sidecar |
| CI | GitHub Actions |
| Containers | Docker; distroless or slim bases |

### 7.4 Configuration

All configuration from environment variables, validated by one Zod schema at boot; boot fails on any invalid value.

| Variable | Rule |
| --- | --- |
| `MODE` | `all` (phase 1), `api`, `worker` |
| `DATABASE_URL` | Application role (`cd_app`): not an owner, no `BYPASSRLS` |
| `DATABASE_MIGRATE_URL` | Migrator role (`cd_migrator`); used only by the release job |
| `REDIS_URL` | |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` | Private bucket |
| `TOKEN_ENCRYPTION_KEY` | Exactly 64 hex chars (32 bytes) for AES-256-GCM; boot fails otherwise |
| `TOKEN_ENCRYPTION_KEY_PREVIOUS` | Optional, for rotation |
| `SESSION_SECRET` | ≥ 32 random bytes |
| `APP_BASE_URL`, `WEB_BASE_URL`, `CORS_ORIGINS` | |
| `COOKIE_DOMAIN`, `AUTH_COOKIE_SAMESITE` | `lax` when web and API share a site; `none` + `Secure` otherwise |
| `SIDECAR_URL`, `INTERNAL_API_KEY` | Constant-time comparison on both sides |
| `INTAKE_DOMAIN`, `INBOUND_MAIL_WEBHOOK_SECRET` | Reject unsigned webhooks |
| `LLM_PRIMARY_*`, `LLM_FALLBACK_*` | Provider, key, model per task class |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS` | Change triggers re-embedding |
| `CONDUCTOR_API_KEY` | Phase 2 |
| `INTUIT_CLIENT_ID`, `INTUIT_CLIENT_SECRET`, `INTUIT_WEBHOOK_VERIFIER` | When an Intuit tenant signs |
| `ERROR_TRACKING_DSN`, `LOG_LEVEL` | |
| `FEATURE_FLAGS` | Default-off flags (e.g. `eml_draft`, `buyer_link`) |

### 7.5 Environments

| Env | Data | Notes |
| --- | --- | --- |
| Local | Seeded demo tenant; anonymised golden subset | `docker compose up` gives PG 16 + pgvector, Redis, MinIO, sidecar, mail catcher |
| CI | Ephemeral containers | Full migrations from zero on every run |
| Staging | Golden set; test tenants; QuickBooks test bench connection | Mirrors production topology |
| Production | Customer data only | US region; never copied to laptops |

---

## 8. Data model and tenancy

### 8.1 Roles

| Role | Owns | Rights |
| --- | --- | --- |
| `cd_migrator` | All `public` tenant tables, extensions, policies | DDL; used only by `prisma migrate deploy` |
| `cd_platform_owner` | All `platform` schema tables and the `SECURITY DEFINER` functions | No login. Owns objects only |
| `cd_app` | Nothing | DML on `public` tenant tables (subject to forced RLS); `EXECUTE` on platform functions; `SELECT/INSERT/UPDATE` on `platform.sessions` only; no `UPDATE`/`DELETE` on `audit_events` |
| `cd_readonly_support` | Nothing | Phase 2+: read-only, audited, time-boxed access for support via `admin` tooling, still under RLS with an explicit tenant |

### 8.2 Tenant isolation

Every `public` table carrying `tenant_id`:

```sql
ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <t> FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON <t>
  USING      (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
```

- With no setting, `current_setting(..., true)` returns NULL and the policy matches nothing: **fails closed**.
- `FORCE` makes the owner subject to policies too. Superusers and `BYPASSRLS` roles still bypass; neither role is used by the app.

`withTenant` (ADR-004):

```typescript
export async function withTenant<T>(
  prisma: PrismaClient,
  tenantId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return work(tx);
    },
    { maxWait: 5_000, timeout: opts.timeoutMs ?? 15_000 },
  );
}
```

Rules:
- HTTP: a Nest interceptor opens `withTenant` with the tenant from the session and puts `tx` on the request context; services receive `tx` as their first parameter.
- Jobs: the processor wraps the whole job body in `withTenant(payload.tenantId, …)` — **except** model calls, ERP calls, sidecar calls and PDF rendering, which run between short transactions. Pattern: *read in tx → call outside → write in tx*.
- Raw SQL uses `tx.$queryRaw` so it sees the setting.
- Never `SET` without `LOCAL` semantics; never `set_config(..., false)`.
- Pool size ≥ (worker concurrency + HTTP concurrency) with headroom; interactive transactions hold a connection for their full duration.
- **Must test:** after a request completes, a fresh query on the same pooled connection sees `current_setting('app.tenant_id', true)` empty; a query as tenant A never returns rows of tenant B for every table and every raw query.

### 8.3 Pre-tenant lookups: the `platform` schema (corrected ADR-003)

Some operations must find the tenant before one is known: login, inbound mail routing, provider webhooks (Microsoft Graph, Gmail, Meta, Intuit, Conductor, billing), the scheduler, and session lookup.

**Why the reviewer's fix needed correcting:** a `SECURITY DEFINER` function runs as its owner. If it reads `public.users` and that table has `FORCE ROW LEVEL SECURITY`, the owner is subject to the policy, `app.tenant_id` is unset, and the function returns no rows. The lookups must therefore read tables that are **not** under tenant RLS.

Design:

```sql
CREATE SCHEMA platform AUTHORIZATION cd_platform_owner;
REVOKE ALL ON SCHEMA platform FROM PUBLIC;
GRANT USAGE ON SCHEMA platform TO cd_app;

CREATE TABLE platform.tenants (
  id            uuid PRIMARY KEY,
  slug          text NOT NULL UNIQUE,
  name          text NOT NULL,
  status        text NOT NULL CHECK (status IN ('trial','pilot','active','suspended','deleting')),
  plan          text NOT NULL,
  region_pack   text NOT NULL DEFAULT 'us',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform.login_identities (
  user_id        uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES platform.tenants(id),
  email_norm     text NOT NULL UNIQUE,          -- lower(trim(email))
  password_hash  text,                          -- Argon2id; NULL for SSO-only users
  mfa_secret_enc bytea,
  disabled_at    timestamptz,
  failed_count   int NOT NULL DEFAULT 0,
  locked_until   timestamptz
);

CREATE TABLE platform.sessions (
  token_hash   bytea PRIMARY KEY,               -- SHA-256 of the random token
  user_id      uuid NOT NULL,
  tenant_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           inet,
  user_agent   text
);

CREATE TABLE platform.intake_routes (
  address_norm text PRIMARY KEY,                -- e.g. acme-7f3k@in.<domain>
  tenant_id    uuid NOT NULL REFERENCES platform.tenants(id),
  mailbox_id   uuid NOT NULL,
  active       boolean NOT NULL DEFAULT true
);

CREATE TABLE platform.external_routes (
  provider     text NOT NULL,                   -- 'graph','gmail','meta','intuit','conductor','billing'
  external_key text NOT NULL,                   -- subscription id, realm id, phone number id, end-user id, customer id
  tenant_id    uuid NOT NULL REFERENCES platform.tenants(id),
  PRIMARY KEY (provider, external_key)
);

ALTER TABLE platform.tenants          OWNER TO cd_platform_owner;
ALTER TABLE platform.login_identities OWNER TO cd_platform_owner;
ALTER TABLE platform.sessions         OWNER TO cd_platform_owner;
ALTER TABLE platform.intake_routes    OWNER TO cd_platform_owner;
ALTER TABLE platform.external_routes  OWNER TO cd_platform_owner;

GRANT SELECT, INSERT, UPDATE ON platform.sessions TO cd_app;
GRANT SELECT ON platform.tenants TO cd_app;   -- no secrets in this table

CREATE FUNCTION platform.lookup_login(p_email text)
RETURNS TABLE (user_id uuid, tenant_id uuid, password_hash text,
               mfa_enabled boolean, disabled boolean, locked_until timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT li.user_id, li.tenant_id, li.password_hash,
         li.mfa_secret_enc IS NOT NULL, li.disabled_at IS NOT NULL, li.locked_until
  FROM platform.login_identities li
  JOIN platform.tenants t ON t.id = li.tenant_id AND t.status <> 'suspended'
  WHERE li.email_norm = lower(trim(p_email));
$$;

CREATE FUNCTION platform.resolve_intake(p_address text)
RETURNS TABLE (tenant_id uuid, mailbox_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT tenant_id, mailbox_id FROM platform.intake_routes
  WHERE address_norm = lower(trim(p_address)) AND active;
$$;

CREATE FUNCTION platform.resolve_external(p_provider text, p_key text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT tenant_id FROM platform.external_routes
  WHERE provider = p_provider AND external_key = p_key;
$$;

-- Writes go through definer functions too (create identity, record login failure,
-- set password, register route). Each validates its inputs and touches one row.

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA platform TO cd_app;
```

Notes:
- Email is globally unique in v1 (one user belongs to one tenant). Multi-tenant membership (consultants, resellers) is a phase-3 change: `login_identities` becomes per-person and a `memberships` table maps person → tenants; login then shows a tenant picker.
- `public.users` holds the tenant-side profile (name, role, preferences) and is under forced RLS. User creation writes both rows in one flow: `withTenant` insert into `public.users`, then `platform.create_identity(...)`. A nightly consistency check reports mismatches.
- The scheduler reads `platform.tenants` to enumerate active tenants, then enters `withTenant` per tenant.

### 8.4 Tenant tables (public schema)

Conventions for every table: `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`, `tenant_id uuid NOT NULL`, `created_at`, `updated_at`; composite indexes lead with `tenant_id`; foreign keys between tenant tables are composite `(tenant_id, id)` so a row can never reference another tenant's row (each referenced table carries `UNIQUE (tenant_id, id)`); money `NUMERIC(18,6)`; quantities `NUMERIC(18,4)`.

#### Users, settings, mailboxes

| Table | Key columns |
| --- | --- |
| `users` | name, email, role (`rep`,`manager`,`admin`,`readonly`), status, preferences jsonb, last_active_at |
| `tenant_settings` | one row: branding (logo key, colours, terms text), quote validity days, default freight rule, currency, timezone, send mode, feature flags |
| `thresholds` | key, scope (`tenant`,`category`), scope_ref, value — e.g. `confidence.green=0.85`, `margin.floor=0.22`, `qty.anomaly.multiplier=3`, `cost.stale.days=30` |
| `mailboxes` | kind (`redirect`,`graph`,`gmail`,`whatsapp`,`upload`), display address, intake address, status, credentials_enc, last_message_at |

#### Intake and understanding

```sql
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  mailbox_id uuid NOT NULL,
  channel text NOT NULL,                       -- REDIRECT, UPLOAD, GRAPH, GMAIL, META_WHATSAPP, SMS
  external_message_id text,                    -- RFC 5322 Message-ID or provider id
  in_reply_to text,
  references_ids text[],
  external_thread_id text,
  sender_address text NOT NULL,
  sender_name text,
  to_addresses text[],
  cc_addresses text[],
  subject text,
  body_text text,
  body_html_key text,                          -- sanitised HTML stored in object storage
  raw_key text NOT NULL,                       -- raw MIME in object storage
  received_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  message_id uuid NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL,
  storage_key text NOT NULL,
  sha256 char(64) NOT NULL,
  kind text,                                   -- xlsx, csv, pdf_digital, pdf_scan, image, other (set after parse)
  page_count int,
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages (tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE message_fingerprints (
  tenant_id uuid NOT NULL,
  fingerprint char(64) NOT NULL,
  kind text NOT NULL,                          -- 'id' (channel + message id) or 'content' (sender + normalised body + attachment hashes)
  message_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, fingerprint)
);

CREATE TABLE rfqs (                            -- one buyer request or PO found in a message
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  message_id uuid NOT NULL,
  intent text NOT NULL,                        -- NEW_RFQ, QUOTE_REVISION, PURCHASE_ORDER, ORDER_STATUS, VENDOR_REPLY, NOISE
  split_index int NOT NULL DEFAULT 0,
  status text NOT NULL,                        -- see 10.4
  stage text NOT NULL,                         -- last completed stage
  customer_id uuid,
  contact_id uuid,
  customer_confidence numeric(4,3),
  header jsonb NOT NULL DEFAULT '{}',          -- ship_to, requested_date, buyer_reference, notes (ExtractedHeader)
  owner_user_id uuid,
  related_quote_id uuid,                       -- revision / PO link
  failure_code text,
  received_at timestamptz NOT NULL,
  drafted_at timestamptz,
  UNIQUE (tenant_id, id)
);

CREATE TABLE rfq_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  rfq_id uuid NOT NULL,
  line_no int NOT NULL,
  raw_text text NOT NULL,
  qty numeric(18,4),
  uom_raw text,
  part_number_raw text,
  description_raw text,
  attributes jsonb NOT NULL DEFAULT '{}',      -- extracted, normalised
  source jsonb NOT NULL,                       -- {attachment_id, sheet, row, page, bbox?, via:'table'|'free_text'|'scan'}
  UNIQUE (tenant_id, rfq_id, line_no),
  UNIQUE (tenant_id, id)
);

CREATE TABLE stage_runs (                      -- every stage output, for replay and audit
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  rfq_id uuid NOT NULL,
  stage text NOT NULL,
  attempt int NOT NULL,
  status text NOT NULL,                        -- ok, failed
  output jsonb,                                -- the stage contract
  error jsonb,
  started_at timestamptz NOT NULL,
  finished_at timestamptz
);

CREATE TABLE llm_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  rfq_id uuid,
  task text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  input_tokens int, output_tokens int,
  cost_usd numeric(12,6),
  latency_ms int,
  outcome text NOT NULL,                       -- ok, schema_repaired, fallback, failed
  response_key text,                           -- full response in object storage (retention-limited)
  created_at timestamptz NOT NULL DEFAULT now()
);
```

#### Catalog and customers

```sql
CREATE TABLE catalog_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  erp_item_id text NOT NULL,
  sku text NOT NULL,
  sku_norm text NOT NULL,
  mpn text, mpn_norm text,
  upc text,
  item_type text NOT NULL DEFAULT 'inventory', -- inventory, non_inventory, assembly, group, service
  name text NOT NULL,
  description text,
  category_code text,
  brand text,
  specs jsonb NOT NULL DEFAULT '{}',           -- typed, normalised attributes per vertical schema
  base_uom text NOT NULL DEFAULT 'EA',
  uom_conversions jsonb NOT NULL DEFAULT '[]', -- [{"uom":"BX","factor":"12","sellable":true,"purchasable":true}]
  list_price numeric(18,6),
  standard_cost numeric(18,6),
  cost_updated_at timestamptz,
  qty_on_hand_cache numeric(18,4),
  qty_available_cache numeric(18,4),
  stock_cached_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  superseded_by uuid,
  embedding vector(1024),                      -- dimension fixed by EMBEDDING_DIMENSIONS; see 13.6
  embedding_model text,
  search_text text GENERATED ALWAYS AS (
    lower(sku || ' ' || coalesce(mpn,'') || ' ' || name || ' ' || coalesce(description,'') || ' ' || coalesce(brand,''))
  ) STORED,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', sku || ' ' || coalesce(mpn,'') || ' ' || name || ' ' || coalesce(description,'') || ' ' || coalesce(brand,''))
  ) STORED,
  erp_synced_at timestamptz NOT NULL,
  UNIQUE (tenant_id, erp_item_id),
  UNIQUE (tenant_id, sku),
  UNIQUE (tenant_id, id)
);
CREATE INDEX catalog_items_tenant_active ON catalog_items (tenant_id) WHERE is_active;
CREATE INDEX catalog_items_sku_norm      ON catalog_items (tenant_id, sku_norm);
CREATE INDEX catalog_items_mpn_norm      ON catalog_items (tenant_id, mpn_norm);
CREATE INDEX catalog_items_upc           ON catalog_items (tenant_id, upc);
CREATE INDEX catalog_items_trgm          ON catalog_items USING gin (search_text gin_trgm_ops);
CREATE INDEX catalog_items_tsv           ON catalog_items USING gin (search_tsv);
CREATE INDEX catalog_items_specs         ON catalog_items USING gin (specs jsonb_path_ops);
-- No HNSW index (ADR-011). Added later by its own migration if measurement requires it.
```

| Table | Key columns / rules |
| --- | --- |
| `uom_codes` | tenant synonym map: raw (`each`,`ea`,`pc`) → code (`EA`); ambiguous codes flagged (`M`, `C`) |
| `catalog_imports` | file key, mapping jsonb, status, counts (rows, valid, rejected), reject report key |
| `customer_part_numbers` | customer_id, part_number_norm, catalog_item_id — unique per (tenant, customer, part_number_norm) |
| `customers` | erp_customer_id, name, email domains text[], price_level, terms, tax code, credit_limit_cache, open_balance_cache, credit_hold_cache, credit_cached_at, is_active |
| `customer_contacts` | customer_id, name, email_norm, phone_e164 |
| `customer_ship_tos` | customer_id, erp_ref, address fields, is_default |
| `customer_item_history` | customer_id, catalog_item_id, avg_qty, last_qty, last_price, last_date, order_count (rebuilt nightly from quotes/orders/ERP history) |
| `vendors` | erp_vendor_id, name, emails, preferred_categories text[] |

#### Learning and pricing rules

```sql
CREATE TABLE sku_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  customer_id uuid,                            -- NULL = tenant-wide
  raw_text_norm text NOT NULL,
  catalog_item_id uuid NOT NULL,
  uom_hint text,
  source text NOT NULL CHECK (source IN ('REP_CORRECTION','REP_ACCEPT','HISTORICAL_PDF','ERP_CROSSREF','ADMIN')),
  confidence numeric(4,3) NOT NULL,
  confirmations int NOT NULL DEFAULT 1,
  usage_count int NOT NULL DEFAULT 0,
  verified_by uuid,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','conflict','retired')),
  last_used_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, customer_id, raw_text_norm),
  FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES catalog_items (tenant_id, id)
);
-- + ENABLE and FORCE ROW LEVEL SECURITY and the tenant policy (8.2)

CREATE TABLE customer_price_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  customer_id uuid,                            -- NULL = all customers (tenant default rule)
  catalog_item_id uuid,
  category_code text,
  rule_type text NOT NULL CHECK (rule_type IN ('FIXED_PRICE','PCT_OFF_LIST','COST_PLUS_PCT','QTY_BREAK','PRICE_LEVEL')),
  rule_payload jsonb NOT NULL,                 -- validated by the Zod schema for its rule_type (15.4)
  priority int NOT NULL DEFAULT 100,
  effective_from date, effective_to date,
  source text NOT NULL DEFAULT 'ADMIN',        -- ADMIN, ERP_IMPORT
  CHECK (catalog_item_id IS NULL OR category_code IS NULL)
);
```

#### Quotations (immutable snapshots, ADR-013)

```sql
CREATE TABLE quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  rfq_id uuid,                                  -- NULL for manually created quotes
  quote_number text NOT NULL,                   -- tenant sequence, e.g. Q-2027-000123
  customer_id uuid,
  owner_user_id uuid,
  current_version int NOT NULL DEFAULT 1,
  status text NOT NULL,                         -- mirrors the current version's status (10.4)
  outcome text,                                 -- won, lost, expired
  outcome_reason text,
  UNIQUE (tenant_id, quote_number),
  UNIQUE (tenant_id, id)
);

CREATE TABLE quote_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  quotation_id uuid NOT NULL,
  version int NOT NULL,
  status text NOT NULL,                         -- draft, in_review, awaiting_approval, approved, sent, superseded
  row_version int NOT NULL DEFAULT 1,           -- optimistic concurrency for edits
  header jsonb NOT NULL,                        -- snapshot: customer name/ref, contact, ship-to, terms, validity, currency, notes
  freight jsonb,                                -- {"mode":"flat"|"pct","value":"25.00","label":"Freight"}
  subtotal numeric(18,6), freight_amount numeric(18,6), total numeric(18,6),
  blended_margin numeric(9,6),
  prices_live boolean NOT NULL DEFAULT false,
  live_snapshot_at timestamptz,
  frozen_at timestamptz,                        -- set on submit; after this, no line or header writes
  submitted_by uuid, approved_by uuid, approved_at timestamptz, approval_note text,
  sent_at timestamptz, sent_by uuid,
  pdf_key text, pdf_sha256 char(64),
  UNIQUE (tenant_id, quotation_id, version),
  UNIQUE (tenant_id, id)
);

CREATE TABLE quote_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  version_id uuid NOT NULL,
  line_no int NOT NULL,
  rfq_line_id uuid,
  raw_buyer_text text,
  catalog_item_id uuid,                         -- reference only; never joined for display of sent versions
  sku_snapshot text, mpn_snapshot text, description_snapshot text,
  requested_qty numeric(18,4), requested_uom text,
  qty numeric(18,4) NOT NULL,                   -- sellable quantity
  uom text NOT NULL,                            -- sellable unit
  conversion_factor numeric(18,6) NOT NULL DEFAULT 1,
  base_qty numeric(18,4) NOT NULL,              -- qty x factor in base units
  unit_price numeric(18,6) NOT NULL,
  price_source text NOT NULL,                   -- ERP_CONTRACT, LOCAL_RULE, CATALOG_TIER, CATALOG_BASE, MANUAL, VENDOR_QUOTE
  price_source_ref text,                        -- rule id, ERP price level, vendor quote id
  unit_cost numeric(18,6),
  cost_source text,
  extended_price numeric(18,6) NOT NULL,
  margin numeric(9,6),
  lead_time_days int,
  stock_available numeric(18,4),
  match_stage text,                             -- EXACT, ALIAS_CUSTOMER, ALIAS_TENANT, RETRIEVAL, MANUAL
  match_confidence numeric(4,3),
  alternatives jsonb,                           -- top 3 candidates at draft time
  is_freight boolean NOT NULL DEFAULT false,
  note text,
  UNIQUE (tenant_id, version_id, line_no)
);

CREATE TABLE quote_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  version_id uuid NOT NULL,
  line_id uuid,                                 -- NULL = header-level
  code text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info','warning','critical')),
  message text NOT NULL,
  data jsonb,
  resolved_at timestamptz, resolved_by uuid, resolution text
);
```

A trigger on `quote_lines` and `quote_versions` rejects `UPDATE`/`DELETE` when the parent version's `frozen_at` is not NULL (except the columns written by send/approve on the version row). Editing a frozen version creates version *n+1* by copying lines.

#### ERP, orders, follow-ups, sourcing, platform services

| Table | Key columns / rules |
| --- | --- |
| `erp_connections` | provider, status, external ids, credentials_enc (AES-256-GCM with key id), capabilities jsonb, max_concurrency, health jsonb, last_health_at |
| `sync_cursors` | entity, cursor (timestamp/token), last_success_at |
| `sync_runs` | entity, mode (full/delta/webhook), started/finished, counts, errors jsonb |
| `erp_writeback_logs` | quotation_id, version, idempotency_key `char(64)`, target_doc_type, dry_run_passed, erp_external_id, erp_reference, status (`PENDING`,`SUCCESS`,`FAILED`,`NEEDS_REVIEW`), attempts, request_payload, response_payload, approved_by — `UNIQUE (tenant_id, idempotency_key)` |
| `inbound_orders` | rfq_id, quote_id, version, buyer_po_number, header jsonb, status |
| `inbound_order_lines` | order_id, line_no, raw_text, qty, uom, unit_price, matched catalog_item_id, quote_line_id |
| `order_differences` | order_id, line refs, kind, severity, resolution |
| `followups` | quotation_id, step, due_at, status (`scheduled`,`drafted`,`sent`,`cancelled`), cancelled_reason |
| `vendor_requests`, `vendor_request_lines`, `vendor_quotes`, `vendor_quote_lines` | per 20 |
| `audit_events` | actor (user/system/job), action, entity, entity_id, before jsonb, after jsonb, request_id, ip, at — app role has INSERT and SELECT only |
| `usage_meters` | period (yyyy-mm), metric (`document_units`,`lines`,`llm_cost_usd`,`erp_reads`), value |
| `notifications` | user_id, kind, payload, read_at |
| `exports` | requested_by, status, file_key, expires_at |

### 8.5 Migration order

| # | Migration | Type |
| --- | --- | --- |
| 001 | Extensions: `vector`, `pg_trgm`, `pgcrypto` (for `gen_random_uuid` if needed), `btree_gin` | SQL |
| 002 | Roles and schemas (`platform`), grants | SQL (run by an admin once per environment; idempotent) |
| 003 | Platform tables + definer functions | SQL |
| 004 | Users, settings, thresholds, mailboxes | Prisma + SQL constraints |
| 005 | Messages, attachments, fingerprints, rfqs, rfq_lines, stage_runs, llm_calls | Prisma |
| 006 | Catalog (generated columns, vector column, indexes), uom_codes, imports, customer part numbers | Prisma + SQL |
| 007 | Customers, contacts, ship-tos, item history, vendors | Prisma |
| 008 | Aliases (`NULLS NOT DISTINCT`), price rules | Prisma + SQL |
| 009 | Quotations, versions, lines, exceptions, freeze trigger | Prisma + SQL |
| 010 | Audit (grants), usage meters, notifications, exports | Prisma + SQL |
| 011 | RLS enable + force + policy on every tenant table | SQL |
| 012+ | Phase 2: ERP connections, sync, write-back, orders, follow-ups | Prisma + SQL (RLS in the same migration) |

**Rule:** every new tenant table's migration includes its RLS statements. CI (8.7) fails if any `public` table with `tenant_id` lacks forced RLS.

### 8.6 Prisma and the raw-SQL objects

- Vector columns are `Unsupported("vector(1024)")` in the Prisma schema and are read/written with raw SQL only (Verified: Prisma documents this pattern).
- Generated columns: declare as `Unsupported` or omit from Prisma models and read via raw SQL; never let Prisma write them.
- `NULLS NOT DISTINCT`, policies, triggers, definer functions, partial indexes: hand-written SQL migrations.

### 8.7 Drift guards in CI

1. `prisma/protected-objects.txt` lists every hand-written object (policies, constraints, indexes, triggers, functions).
2. CI fails if any new migration file contains `DROP` or `DISABLE` targeting a protected object, or `NO FORCE ROW LEVEL SECURITY`.
3. After `migrate deploy` on an empty database, a test queries the catalog and asserts:
   - every `public` table with a `tenant_id` column has `relrowsecurity` **and** `relforcerowsecurity` true and at least one policy;
   - the alias unique index has `indnullsnotdistinct = true`;
   - the freeze trigger exists on `quote_lines` and `quote_versions`;
   - `cd_app` has no `UPDATE`/`DELETE` on `audit_events`, and no direct `SELECT` on `platform.login_identities`.
4. `prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma` must produce nothing except known raw-SQL objects (filtered by the protected list); any other diff fails.

### 8.8 Retention

| Data | Default retention | Notes |
| --- | --- | --- |
| Raw MIME, attachments | 24 months | Contract-configurable |
| Model responses (`response_key`) | 90 days | Needed for debugging and eval; then metadata only |
| Quote versions, PDFs, audit events | Life of contract + 7 years, or per contract | Legal records for the customer |
| Sessions | 30 days after expiry | |
| Deleted tenant | Hard delete within 30 days of the request, backups expire on their own schedule | Logged and confirmed in writing |

---

## 9. Authentication, sessions and permissions

### 9.1 Login

1. `POST /v1/auth/login {email, password}` → `platform.lookup_login(email)`.
2. Constant-time path: always run an Argon2id verify (against a dummy hash if no user) so timing does not reveal accounts.
3. Locked or disabled → generic error. Failed attempts increment `failed_count`; 10 failures lock for 15 minutes (definer function).
4. MFA (required for admins, optional for others): TOTP step returns a short-lived pending token; `POST /v1/auth/mfa`.
5. On success: 32 random bytes → cookie value; SHA-256 stored in `platform.sessions`; cookie `cd_session`, `HttpOnly`, `Secure`, `SameSite=Lax` (or `None; Secure` across sites), path `/`, 12-hour idle timeout, 7-day absolute.
6. Audit `auth.login` (no password, no token).

### 9.2 CSRF and CORS

- With `SameSite=Lax`, state-changing requests also require header `X-CSRF-Token` matching a token bound to the session (double-submit), because some flows may run cross-site later.
- CORS: exact origins from `CORS_ORIGINS`; credentials allowed; no wildcard.

### 9.3 OAuth flows (phase 2+: Microsoft, Google, Intuit, Meta)

- `state` = random 32 bytes stored in Redis for 10 minutes with tenant, user and PKCE verifier; single use.
- Redirect URIs fixed per environment.
- Tokens encrypted with AES-256-GCM (key id stored with ciphertext for rotation) in `erp_connections` or `mailboxes`.

### 9.4 Permissions

| Action | Rep | Manager | Admin | Read-only |
| --- | --- | --- | --- | --- |
| View inbox, requests, quotes | Own + unassigned (tenant setting: all) | All | All | All |
| Edit draft, submit | Yes | Yes | Yes | No |
| Approve exceptions (margin, credit) | No | Yes | Yes | No |
| Send / mark sent | Yes (after approval) | Yes | Yes | No |
| Write to ERP | Yes (approved versions) | Yes | Yes | No |
| Edit price rules, thresholds | No | Yes | Yes | No |
| Manage aliases | Suggest | Yes | Yes | No |
| Users, mailboxes, connectors, billing, export | No | No | Yes | No |
| Replay failed jobs | No | No | Yes | No |
| View audit | No | Yes | Yes | No |

Implement as a Nest guard with a static permission map (`permissions.ts`) shared with the front end via `contracts`; the UI hides what the guard forbids, the guard is the authority.

### 9.5 Single sign-on (phase 2)

OIDC with Microsoft Entra ID and Google. Map email to an existing user; just-in-time creation only if an admin enables it with a default role. SSO-only users have `password_hash = NULL`.

---

## 10. Pipeline, jobs and state machines

### 10.1 Job chain

| # | Queue / job | Reads | Writes | External calls | Next |
| --- | --- | --- | --- | --- | --- |
| 1 | `intake.receive` | Webhook payload / upload | `messages`, `attachments`, fingerprints; raw files in storage | Storage | 2 (or stop on duplicate) |
| 2 | `understand.classify` | Message headers, body, attachment names | `rfqs` (one per request found), intent | Model | 3 per rfq (intents NEW_RFQ, QUOTE_REVISION, PURCHASE_ORDER); other intents go to their own handlers |
| 3 | `understand.parse` | Attachments | `stage_runs(parse)` = `ParsedDocument[]` | Sidecar | 4 |
| 4 | `understand.extract` | Parsed docs + body | `rfq_lines`, `rfqs.header` | Model (column map, free text, scans) | 5 |
| 5 | `customers.resolve` | Sender, domain, signature, header hints | `rfqs.customer_id`, `contact_id`, `customer_confidence` | — | 6 |
| 6 | `match.lines` | Lines, catalog, aliases, customer part numbers | `stage_runs(match)` = `MatchResult[]` | Model (rerank, batched) | 7 |
| 7 | `price.draft` | Matches, customer, rules, live snapshot | `quotations`, `quote_versions` (v1 draft), `quote_lines` | ERP live call (phase 2) | 8 |
| 8 | `rules.check` | Draft version | `quote_exceptions` | — | 9 |
| 9 | `notify.draft` | Draft | Socket `rfq.new`, notifications | — | — |

Side chains: `orders.compare` (PO intent), `followups.tick`, `vendor.reply` (VENDOR_REPLY intent), `status.reply` (ORDER_STATUS), `catalog.import`, `catalog.enrich`, `catalog.embed`, `erp.sync.*`, `erp.write`, `render.pdf`, `export.build`, `tenant.delete`, `nightly.*` (item history, consistency checks, alias decay).

### 10.2 Job rules (all queues)

- Payload: `{ tenantId, entityId, requestId, attempt? }` only. All data is read from the database.
- First action: load the entity and check `stage`/`status`. If the work is already done, exit successfully (idempotent re-delivery).
- Write the stage output and the stage/status transition in **one** transaction.
- Long external calls happen **outside** transactions (read → call → write).
- Retries: exponential backoff (2 s base, factor 4, jitter), max 5 attempts; then dead-letter queue, entity marked `failed` with `failure_code`, admin notified.
- Timeouts: model 60 s (scan reading 120 s), sidecar 120 s, ERP 30 s (Conductor jobs may need longer; configure per connector).
- Every log line carries `requestId`, `tenantId`, `jobId`, `stage`.
- Job IDs are deterministic where duplication matters (`intake:<tenant>:<fingerprint>`, `write:<idempotency key>`) so BullMQ itself dedupes.

### 10.3 Concurrency and locks

| Scope | Mechanism | Limit |
| --- | --- | --- |
| Model provider | BullMQ rate limiter per queue | Provider quota |
| ERP per tenant | Redis lock `cd:erp:<tenant>` (token + TTL + renewal) | `connector.maxTenantConcurrency` (QBD 1, NetSuite 2–3, others per 17) |
| Sidecar | Worker concurrency on `understand.parse` and `render.pdf` | CPU-bound; 2 per sidecar CPU |
| Per-request ordering | Jobs for one rfq are chained, not parallel | — |

A job that cannot get its lock re-enqueues itself with a 5–15 s delay; it never blocks a worker.

### 10.4 State machines

**Request (`rfqs.status`)**

```mermaid
stateDiagram-v2
  [*] --> received
  received --> parsing
  parsing --> extracted
  extracted --> matched
  matched --> drafted
  parsing --> needs_attention: unreadable / unsupported
  extracted --> needs_buyer: missing required info (clarification sent)
  needs_buyer --> extracted: buyer replied
  received --> closed: duplicate / noise
  parsing --> failed
  extracted --> failed
  matched --> failed
  failed --> received: admin replay
  drafted --> [*]
```

**Quote version (`quote_versions.status`)**

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> in_review: rep opens
  in_review --> awaiting_approval: submit with critical exceptions
  in_review --> approved: submit, no critical exceptions
  awaiting_approval --> approved: manager approves
  awaiting_approval --> in_review: manager rejects
  approved --> sent: rep marks sent / send action
  sent --> superseded: new version created
  approved --> superseded: edited after approval
```

Quotation outcome (`won`, `lost`, `expired`) is separate from version status. ERP write state lives in `erp_writeback_logs`, not in the status, so "sent" and "written to ERP" are independent facts.

Every transition is a function in `quotations` that checks the allowed edge, writes the new status and an audit event in the same transaction. Disallowed transitions throw `409 INVALID_TRANSITION`.

### 10.5 Contracts (packages/contracts)

All money and quantities are decimal strings matching `^-?\d+(\.\d+)?$`.

```typescript
export const NormalisedMessage = z.object({
  tenantId: z.string().uuid(),
  mailboxId: z.string().uuid(),
  channel: z.enum(['REDIRECT','UPLOAD','GRAPH','GMAIL','META_WHATSAPP','SMS']),
  externalMessageId: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  externalThreadId: z.string().nullable(),
  sender: z.object({ address: z.string(), name: z.string().nullable() }),
  to: z.array(z.string()), cc: z.array(z.string()),
  subject: z.string().nullable(),
  bodyText: z.string(),
  bodyHtmlKey: z.string().nullable(),
  rawKey: z.string(),
  receivedAt: z.string().datetime(),
  attachments: z.array(z.object({
    attachmentId: z.string().uuid(), filename: z.string(), mimeType: z.string(),
    sizeBytes: z.number().int(), storageKey: z.string(), sha256: z.string().length(64),
  })),
});

export const CellRef = z.object({
  attachmentId: z.string().uuid(),
  sheet: z.string().optional(), row: z.number().int().optional(), col: z.number().int().optional(),
  page: z.number().int().optional(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), // phase 2 OCR
});

export const ParsedDocument = z.object({
  attachmentId: z.string().uuid(),
  kind: z.enum(['xlsx','csv','pdf_digital','pdf_scan','image','docx','other']),
  tables: z.array(z.object({
    ref: CellRef, headerRowIndex: z.number().int().nullable(),
    headers: z.array(z.string()), rows: z.array(z.array(z.string())),
    rowRefs: z.array(CellRef),
  })),
  textBlocks: z.array(z.object({ ref: CellRef, text: z.string() })),
  scanPages: z.array(z.object({ page: z.number().int(), imageKey: z.string() })),
  warnings: z.array(z.string()),
});

export const ExtractedLine = z.object({
  lineNo: z.number().int(),
  rawText: z.string(),
  qty: Decimal.nullable(), uomRaw: z.string().nullable(),
  partNumberRaw: z.string().nullable(), descriptionRaw: z.string().nullable(),
  attributes: z.record(z.string(), z.unknown()),
  source: CellRef.extend({ via: z.enum(['table','free_text','scan']) }),
});

export const ExtractedHeader = z.object({
  customerHints: z.object({ companyName: z.string().nullable(), accountNumber: z.string().nullable() }),
  contact: z.object({ name: z.string().nullable(), email: z.string().nullable(), phone: z.string().nullable() }),
  shipTo: z.object({ raw: z.string().nullable() }),
  requestedDate: z.string().nullable(),   // ISO date if parseable, else null + raw
  requestedDateRaw: z.string().nullable(),
  buyerReference: z.string().nullable(),  // their RFQ/PO number
  quoteReference: z.string().nullable(),  // our quote number if cited (revisions, POs)
  notes: z.string().nullable(),
});

export const MatchCandidate = z.object({
  catalogItemId: z.string().uuid(), score: z.number(),
  stage: z.enum(['EXACT','ALIAS_CUSTOMER','ALIAS_TENANT','RETRIEVAL']),
  tier: z.number().int().optional(),
  conflicts: z.array(z.object({ attribute: z.string(), requested: z.string(), item: z.string() })),
});
export const MatchResult = z.object({
  lineNo: z.number().int(),
  chosen: MatchCandidate.nullable(),
  alternatives: z.array(MatchCandidate).max(3),
  confidence: z.number().min(0).max(1),
  relaxedTier: z.number().int().nullable(),
});
```

`PricedLine`, `PricedQuote`, `RuleException`, `LiveCommercialSnapshot`, `DraftErpDocument` are defined in 15 and 17.

### 10.6 Replay

`POST /v1/admin/rfqs/:id/replay {fromStage}` deletes outputs of `fromStage` and later stages for that rfq (drafts not yet in review only; reviewed or sent quotes are never touched), resets status, enqueues the stage. Audit `rfq.replay`.

---

## 11. Intake

### 11.1 Redirect address (phase 1, primary)

- Each mailbox gets `<tenant-slug>-<6 random>@in.<INTAKE_DOMAIN>`; stored in `platform.intake_routes`.
- An inbound mail provider receives mail for `in.<domain>` and posts raw MIME (or a parsed payload plus raw) to `POST /v1/webhooks/inbound-mail`. Choose a provider that (a) gives the raw MIME, (b) signs webhooks, (c) supports ≥ 40 MB messages. *Unverified which providers meet all three; confirm in M1.*
- Webhook handler: verify signature → store raw MIME in storage (`raw/<tenant>/<yyyy>/<mm>/<uuid>.eml`) → resolve tenant via `platform.resolve_intake(recipient)` → enqueue `intake.receive` → `200` fast. Unknown recipient: store in a quarantine prefix, `202`, alert.
- `intake.receive` parses MIME (Node: `mailparser` or equivalent), extracts headers incl. `Message-ID`, `In-Reply-To`, `References`; sanitises HTML (allow-list, no remote content); stores attachments; computes fingerprints; creates `messages`.
- **Redirect vs forward detection:** if `From` equals the customer's own shared mailbox and the body starts with a forward marker, the rule is a forward, not a redirect. Mark the mailbox `needs_redirect_fix`, still process (parse the forwarded original from the body/attached `.eml` where possible), and show the admin a banner with instructions.
- Onboarding test: the wizard sends a test message to the customer's shared mailbox (via a link the admin clicks to send from their own client) and confirms the redirect arrives with original sender and Message-ID.
- Some Microsoft 365 tenants block automatic external forwarding by policy; the onboarding guide includes the admin step to allow it for that mailbox. *Confirm current Microsoft default during M1.*

### 11.2 Manual upload (phase 1)

`POST /v1/rfqs/upload` returns presigned PUT URLs for files; `POST /v1/rfqs/upload/:id/complete` registers them with optional customer pre-selection and creates a synthetic `NormalisedMessage` (channel `UPLOAD`, sender = the user).

### 11.3 Duplicate gate

Two fingerprints per message, both inserted with `ON CONFLICT DO NOTHING`:
- `id`: SHA-256(tenantId | channel | externalMessageId) — catches webhook re-deliveries.
- `content`: SHA-256(tenantId | lower(sender) | normalised body (whitespace-collapsed, quoted history and signatures removed) | sorted attachment hashes) — catches re-sends and re-forwards.

If either already exists: status `closed`, reason `duplicate`, link to the original; visible in the inbox under "Duplicates" for 7 days.

### 11.4 Thread linking

On every message: look up `In-Reply-To` / `References` against `messages.external_message_id` and against Message-IDs of quotes Counterdesk produced. If matched, set `related_quote_id` and hint the classifier (`QUOTE_REVISION` or `PURCHASE_ORDER` are then likely). Also match our quote number pattern in subject/body (`Q-\d{4}-\d{6}`).

### 11.5 Classification and splitting

Model task `classify` (26.2). Input: subject, first 4,000 chars of cleaned body, attachment names and types, thread-link hints. Output: list of `{intent, summary, attachmentIds[], bodySpan?}` — one entry per distinct request. Rules:
- Low confidence (< 0.6) → intent `NEW_RFQ` with `needs_attention` flag (better a false draft than a missed request).
- `NOISE` (newsletters, auto-replies, delivery failures) → `closed`. Out-of-office replies detected by headers (`Auto-Submitted`, `X-Autoreply`) before any model call.
- `VENDOR_REPLY` only when the sender matches a vendor or the thread links to a vendor request.

### 11.6 Microsoft 365 mailbox (phase 2)

- Microsoft Graph with admin consent; application permission scoped to the shared mailbox via an application access policy where possible.
- Delta query on the inbox folder + change notifications (subscriptions); subscription IDs in `platform.external_routes`; renewal job before expiry; resync via delta on any missed notification.
- Messages fetched as MIME to keep one parsing path.

### 11.7 Gmail (phase 3)

- Gmail API with `history` sync and optional Pub/Sub push. Restricted scope requires Google's security assessment: start it when phase 2 begins.

### 11.8 WhatsApp and SMS (phase 3)

- Meta WhatsApp Cloud API via Embedded Signup only; webhook verification; media download to storage; text and documents become a `NormalisedMessage` with `channel=META_WHATSAPP`, sender E.164.
- Billing (Verified): from 1 Oct 2026 Meta charges per service message beyond a monthly free allowance and charges utility templates inside the service window. Tenants link their own Meta payment method; Counterdesk counts delivered messages from status webhooks per tenant.
- Replies are drafted in the workbench and sent only on rep action; templates for follow-ups need Meta approval.
- SMS via a provider (e.g., Twilio) for US field contractors, same flow.

---

## 12. Document understanding and the sidecar

### 12.1 Sidecar service

Python 3.12, FastAPI, uvicorn; private network only; every request carries `X-Internal-Key` compared with `hmac.compare_digest`; files read and written by storage key (presigned URLs passed in, never public).

| Endpoint | Input | Output |
| --- | --- | --- |
| `POST /v1/parse` | `{attachmentId, url, filename, mimeType}` | `ParsedDocument` |
| `POST /v1/render-pages` | `{url, pages[], dpi}` | `[{page, uploadUrl→imageKey}]` PNG pages for vision reading |
| `POST /v1/ocr` (phase 2) | `{url, pages[]}` | text blocks with bounding boxes |
| `POST /v1/render/quote-pdf` | `QuotePdfModel` (JSON) + `uploadUrl` | `{sha256, bytes, pages}` |
| `GET /healthz` | — | status, versions |

Limits: max 40 MB per file, 300 pages per PDF, 50 sheets, 20,000 rows per sheet; beyond limits return a warning and partial output. Memory limit on the container; each parse runs with a per-request timeout.

### 12.2 Spreadsheets (xlsx, xls, csv)

Libraries: `openpyxl` (xlsx, read-only + data-only), `xlrd` for legacy xls if needed, `pandas` for CSV with sniffed delimiter and encoding (`charset-normalizer`).

Header-row detection per sheet:
1. Unmerge merged cells by propagating the top-left value across the merged range.
2. Scan the first 30 rows. Score each row: number of non-empty text cells, share of cells matching a header lexicon (`qty`, `quantity`, `uom`, `unit`, `part`, `p/n`, `item`, `description`, `desc`, `mfr`, `size`, `material`, `price`, plus vertical-pack synonyms), and whether the rows below are mostly non-empty with numeric content in some column.
3. Pick the highest-scoring row above a threshold; if none, `headerRowIndex = null` and the model maps columns from the first rows.
4. Data rows: from header+1 until 5 consecutive empty rows or a "total" row.
5. Ignore hidden sheets unless they are the only sheet; keep sheet names.
6. Normalise cells to strings: numbers without float artefacts (use the cell's number format where present; `Decimal(str(value))`), dates to ISO.

Multi-tab bills of material produce one table per sheet; extraction treats each table separately and line numbers continue across sheets.

### 12.3 Digital PDFs

`pdfplumber` for tables (lattice then stream strategies), `PyMuPDF` for text blocks and text density. A page is **digital** if extractable characters ≥ 200 or ≥ 30% of the page area has text boxes; otherwise **scan**. Thresholds are tuned on the golden set.

### 12.4 Scans and photos (ADR-010)

Phase 1: scan pages (and images: jpg, png, heic converted, tiff) are rendered at 200 dpi (max 2,000 px long side), stored, and listed in `scanPages`. Job 4 calls task `read_scan` with up to 4 page images per call and the same output schema as `extract_lines`; lines carry `via:'scan'` and an info exception `SCAN_SOURCE` so reps look twice. Handwriting is attempted; low-confidence lines are flagged.

Phase 2: layout-aware OCR returns text with coordinates; extraction then records `bbox` so the workbench can highlight the source region. The vision path remains a fallback.

### 12.5 Column mapping and row reading (ADR-009)

For each table: send headers + first 8 data rows to task `map_columns` → `{qty: colIndex|null, uom, partNumber, description, customerPartNumber, manufacturer, attributes: {name: colIndex}, lineNumber, notes}` with a per-field confidence. Code then reads **every** row with that mapping:
- Skip rows with no description, part number or quantity.
- Parse quantities with locale-safe rules (`1,000` → 1000; `1.000` ambiguous → flag); units split from quantities (`24ea`, `2 bx`).
- Rows where quantity is absent keep `qty = null` and raise `MISSING_QTY` later.

If mapping confidence is low for qty or description, the table goes to `extract_lines` as text in chunks of 80 rows (rare fallback).

### 12.6 Free-text emails

Clean the body first: strip quoted history (`On ... wrote:`, `-----Original Message-----`, `>` lines), signatures (heuristics + common separators), disclaimers. Send the cleaned body to `extract_lines` and `extract_header`. Chunk bodies longer than ~12,000 characters by paragraph with overlap; dedupe lines by (raw text, qty).

### 12.7 Attribute extraction from lines

Before any model, the vertical pack's deterministic extractors run on each line's raw text (13.4): sizes (`1/2"-13 x 2"`, `M12x1.75x50`, `12mm`), materials (`304`, `316`, `SS`, `zinc`), pressure classes, voltages, pack sizes. Results go to `rfq_lines.attributes` in normalised form with the original text preserved.

### 12.8 Customer resolution (job 5)

Ordered rules, first confident hit wins:
1. Sender email exact match in `customer_contacts` → confidence 0.98.
2. Thread link to a previous quote → that quote's customer, 0.97.
3. Account number in header hints matching `customers.erp_customer_id` → 0.95.
4. Sender domain in `customers.email_domains` (excluding free-mail domains) → 0.9; several customers share the domain → pick by most recent activity, 0.7.
5. Fuzzy company name (`pg_trgm` similarity ≥ 0.6) from header hints or signature → 0.6–0.8.
6. Otherwise `customer_id = null` and exception `CUSTOMER_UNKNOWN` (critical): pricing falls back to catalog base and the rep must pick a customer before submit.

New contacts confirmed by the rep are written to `customer_contacts`.

---

## 13. Catalog, enrichment and vertical packs

### 13.1 Import (CSV, phase 1; ERP sync, phase 2)

1. Admin uploads CSV/XLSX; the wizard shows the first 20 rows and proposes a mapping (header lexicon + model `map_columns`) to: `erp_item_id`, `sku`, `mpn`, `upc`, `name`, `description`, `category`, `brand`, `base_uom`, `list_price`, `standard_cost`, `qty_on_hand`, `qty_available`, `is_active`, and unit conversion columns (`uom_2`, `factor_2`, …). Admin confirms.
2. Rows load into a temp staging table; validation: SKU present and unique, `erp_item_id` defaults to SKU, prices parse as decimals, units known (else added to `uom_codes` for review).
3. Reject report (CSV with row number and reason) stored and linked.
4. Upsert valid rows; items missing from a **full** file are marked inactive (never deleted); delta files only upsert.
5. Price list file (customer price levels, contract prices) imports into `customer_price_rules` with `source='ERP_IMPORT'`.
6. Enqueue `catalog.enrich` and `catalog.embed` in batches of 500 for changed items only (hash of the text fields decides "changed").

### 13.2 Normalisation functions (packages/contracts or matching/normalise.ts)

| Function | Rule |
| --- | --- |
| `normId(s)` | NFKC; upper-case; remove spaces, `-`, `_`, `.`, `/`; keep leading zeros |
| `normAliasText(s)` | NFKC; lower-case; collapse whitespace; unify quote marks (`″`,`”` → `"`); keep `.`, `/`, `-`, `x`, `"`; remove noise words from the pack's list |
| `normUom(raw, tenant)` | `uom_codes` lookup; ambiguous → null + flag |
| `normDimension(value, unit)` | to the attribute's base unit (decimal string); keep original text |
| `normEmail(s)` | lower + trim |

### 13.3 Enrichment

1. Deterministic extractors from the vertical pack run on name + description.
2. Remaining attributes required by the pack's schema and not found → model task `enrich_item` (batch 20 items per call), output validated against the schema; values outside allowed enums are dropped.
3. Store in `specs` with provenance `{"_src": {"thread_pitch": "regex", "material": "llm"}}`.
4. Admin can review a sample in the catalog screen; corrections are stored and win over regenerated values (`specs_overrides jsonb`, merged at read).

### 13.4 Vertical pack format

```yaml
# packages/vertical-packs/fasteners/pack.yaml
id: fasteners
version: 1
attributes:
  - key: diameter
    type: length            # numeric with unit conversion
    base_unit: in
    tolerance: "0.001"
    reliability: high       # order for tier relaxation (high kept longest)
  - key: thread_pitch
    type: text
    normalise: thread_pitch # named normaliser in code
    reliability: high
  - key: length
    type: length
    base_unit: in
    tolerance: "0.001"
    reliability: high
  - key: material
    type: enum
    values: [steel, stainless_304, stainless_316, brass, aluminum, nylon]
    synonyms: { "18-8": stainless_304, "304ss": stainless_304, "ss316": stainless_316 }
    reliability: medium
  - key: finish
    type: enum
    values: [plain, zinc, hot_dip_galvanized, black_oxide]
    synonyms: { galv: hot_dip_galvanized, hdg: hot_dip_galvanized, "zn": zinc }
    reliability: low
  - key: head
    type: enum
    values: [hex, socket, flat, button, pan, carriage]
    reliability: medium
extractors:
  - name: inch_thread
    regex: '(?<dia>\d+/\d+|\d+(?:\.\d+)?)"?\s*-\s*(?<tpi>\d+)\s*[xX]\s*(?<len>\d+(?:\s+\d+/\d+|/\d+|\.\d+)?)"?'
    emits: { diameter: "{dia} in", thread_pitch: "{tpi} tpi", length: "{len} in" }
  - name: metric_thread
    regex: 'M(?<dia>\d+(?:\.\d+)?)\s*[xX]\s*(?<pitch>\d+(?:\.\d+)?)\s*[xX]\s*(?<len>\d+)'
    emits: { diameter: "{dia} mm", thread_pitch: "{pitch} mm", length: "{len} mm" }
noise_words: [please, need, asap, urgent, usual, qty, pcs, the, of, for]
abbreviations: { ss: stainless, galv: galvanized, hx: hex, shcs: socket head cap screw }
equivalences: []            # explicit trade equivalences only, e.g. DN15 <-> NPS 1/2 in a PVF pack
uom_synonyms: { ea: EA, each: EA, pc: EA, pcs: EA, bx: BX, box: BX, cs: CS, case: CS }
```

A loader validates packs at boot (Zod), compiles regexes, and exposes `extract(text) → attributes`. Packs are versioned; re-enrichment runs when a tenant's pack version changes. **Metric and imperial are never equated by rounding**; only explicit `equivalences` link them.

### 13.5 Unit conversions per item

`uom_conversions` entries: `{uom, factor, sellable, purchasable}` where `factor` = base units per one of this unit. The base unit has factor 1. Validation: factors > 0; exactly one base; at least one sellable unit.

### 13.6 Embeddings

- Text: `"{sku} | {mpn} | {name} | {description} | " + key attributes as "k=v"`.
- Model and dimension chosen in M2 by golden-set comparison (two candidates). The column type must match `EMBEDDING_DIMENSIONS`; changing it is a migration plus a re-embed job.
- Query embedding: the cleaned line text plus extracted attributes in the same format.
- Embeddings computed in batches; failures retried; items without embeddings are still found by lexical search.

---

## 14. Matching engine

### 14.1 Cascade per line

| Stage | Method | Result | Skips later stages when |
| --- | --- | --- | --- |
| 1 Exact identifier | `normId` lookup on `sku_norm`, `mpn_norm`, `upc`, and `customer_part_numbers` (customer first) | Candidate(s) with stage `EXACT` | Exactly one active item matches **and** no hard-attribute conflict with extracted attributes |
| 2 Alias | `sku_aliases` by `(customer_id, normAliasText(raw))`, then `(NULL, …)`; status `active` only | Stage `ALIAS_CUSTOMER` / `ALIAS_TENANT` | Alias verified (`confirmations ≥ 2` for tenant-wide, or `verified_by` set) and target active and no conflict |
| 3 Tiered retrieval | 14.2 | Up to 25 candidates | — |
| 4 Rerank | 14.4, only for lines not resolved by 1–2 | Ordered candidates, conflicts | — |

An exact hit with a conflict (e.g. buyer wrote part number X but "316" while X is 304) does not skip: it becomes the top candidate with the conflict recorded and confidence capped (14.5).

### 14.2 Tiered retrieval (ADR-011, ADR-012)

Inputs: tenant, cleaned query text `q` (noise words removed, abbreviations expanded), token list `toks` (sanitised to `[a-z0-9./"-]`), query embedding `v`, extracted attributes split into **categorical** (enum/text → JSONB containment) and **numeric** (value ± tolerance → range predicates).

```
tier 1: all extracted attributes as filters
tier 2: drop the lowest-reliability attribute(s), keep 'high'
tier 3: no attribute filters; attributes used only to boost
Run tier 1. If < 5 candidates, run tier 2. If still < 5, run tier 3.
Always union the top 10 unfiltered lexical results.
```

Each tier runs one query, inside `withTenant`, after
`SELECT set_config('pg_trgm.word_similarity_threshold', '0.3', true);` (value tuned on the golden set, range 0.25–0.4). The filter predicate is applied **inside** every candidate CTE:

```sql
-- $1 tenant, $2 q (cleaned text), $3 tokens text[] (sanitised), $4 query vector,
-- $5 categorical filter jsonb (or '{}'), plus generated numeric range predicates
WITH filt AS (
  SELECT id, search_text, search_tsv, embedding
  FROM catalog_items
  WHERE tenant_id = $1 AND is_active
    AND specs @> $5::jsonb
    /* generated, per numeric attribute in this tier:
       AND (specs->>'diameter')::numeric BETWEEN $6 AND $7 */
),
lex AS (
  SELECT id, row_number() OVER (ORDER BY word_similarity($2, search_text) DESC) AS r
  FROM filt WHERE $2 <% search_text
  ORDER BY word_similarity($2, search_text) DESC LIMIT 50
),
fts AS (
  SELECT id, row_number() OVER (ORDER BY ts_rank_cd(search_tsv, tq) DESC) AS r
  FROM filt, to_tsquery('simple', array_to_string($3::text[], ' | ')) tq
  WHERE search_tsv @@ tq
  ORDER BY ts_rank_cd(search_tsv, tq) DESC LIMIT 50
),
vec AS (
  SELECT id, row_number() OVER (ORDER BY embedding <=> $4::vector) AS r
  FROM filt WHERE embedding IS NOT NULL
  ORDER BY embedding <=> $4::vector LIMIT 50
),
fused AS (
  SELECT id, sum(1.0 / (60 + r)) AS rrf
  FROM (SELECT * FROM lex UNION ALL SELECT * FROM fts UNION ALL SELECT * FROM vec) u
  GROUP BY id
)
SELECT c.id, c.sku, c.name, c.specs, c.base_uom, c.uom_conversions, f.rrf
FROM fused f JOIN catalog_items c ON c.id = f.id
ORDER BY f.rrf DESC
LIMIT 25;
```

Notes:
- Tokens are sanitised in code before the call so `to_tsquery` never receives operator characters; part-number tokens are also matched in stage 1.
- `vec` is an exact scan within the tenant's filtered rows (no HNSW exists; ADR-011). With ≤ 100,000 items per tenant this is expected to meet the 150 ms target; measure in M2 on the largest pilot catalog. If p95 exceeds target: (a) add HNSW and set `hnsw.iterative_scan = relaxed_order` and a sufficient `hnsw.ef_search`/`hnsw.max_scan_tuples` inside the transaction, re-sorting the materialised results; or (b) list-partition `catalog_items` by tenant for outsized tenants. Record the decision as an ADR.
- Numeric range predicates on JSONB are not index-assisted; at tenant scale the tenant filter bounds the scan. If needed, add expression indexes for the two most-filtered attributes of a vertical.
- Lexical-only union (always on): run `lex` + `fts` without `filt` predicates, top 10, merged into the candidate set before reranking, marked `tier=0`.

### 14.3 Candidate post-processing

For each candidate compute, in code:
- attribute agreement per extracted attribute: `match`, `conflict`, `unknown` (item lacks the attribute);
- unit compatibility: can the requested unit be sold for this item (13.5)?
- customer history: has this customer bought it (from `customer_item_history`)?

Hard conflicts on `reliability: high` attributes push a candidate down regardless of fusion score.

### 14.4 Rerank (stage 4)

- Only lines not resolved by stages 1–2.
- Batch up to 10 lines per call; each line sends raw text, extracted attributes, and its ≤ 25 candidates as `{id_short, sku, name, key attributes}` (short IDs `c1…c25` per line, mapped back in code).
- Output per line: ordered `id_short` list (top 5) and conflict notes. Code rejects unknown IDs and missing lines (missing → keep fusion order, flag `RERANK_MISSING`).
- Deterministic fallback when both providers fail: fusion order with attribute agreement as the tiebreaker; confidence capped at 0.7.
- Phase 2 option: a cross-encoder model in the sidecar replaces the model call if cost or latency demands it; the contract stays the same.

### 14.5 Confidence (code-computed, never the model's own number)

Starting formula, calibrated on the golden set in M2:

| Situation | Confidence |
| --- | --- |
| Exact identifier, single active item, no conflicts | 0.99 |
| Customer alias, verified, target active, no conflicts | 0.97 |
| Tenant alias with ≥ 2 confirmations | 0.93 |
| Alias from historical PDFs only (unconfirmed) | 0.85 |
| Retrieval, reranker top, all high-reliability attributes match, top-2 gap large | 0.80–0.92 |
| Retrieval, unknown attributes or small gap | 0.55–0.79 |
| Any high-reliability conflict on the chosen item | ≤ 0.50 |
| No candidates | 0 (line unmatched) |

Display bands from `thresholds`: green ≥ 0.85, yellow 0.60–0.85, red < 0.60 or any conflict. Calibrate so that "green" lines are correct ≥ 98% of the time on the golden set.

### 14.6 Learning

On **approval** of a version (not on every keystroke):
- Line whose final item differs from the draft's chosen item → upsert customer alias `(customer, normAliasText(raw))` → final item, `source='REP_CORRECTION'`, `verified_by=user`. If an alias existed pointing elsewhere → set the old one `retired` and create the new one.
- Line accepted unchanged that came from stage 3/4 → upsert customer alias with `source='REP_ACCEPT'`, `confirmations` +1.
- Tenant-wide promotion: when **two different customers** (or two approvals at least 7 days apart) map the same normalised text to the same item, create or confirm the tenant-wide alias.
- Conflict: same text, same scope, different items confirmed by different users within 30 days → both `conflict`, neither used automatically; shown in the alias manager.
- Decay (nightly): aliases unused for 365 days drop to `confidence × 0.9` per year; retired at < 0.5. Historical-PDF aliases that are never confirmed expire after 180 days.
- Customer part numbers seen on approved lines with a part-number column are written to `customer_part_numbers` (stage 1 next time).

### 14.7 History bootstrap

Admin uploads 20–50 past quotes/invoices (PDF). Each is parsed like an inbound document; header extraction finds the customer; line items with the distributor's SKU (from the quote's own SKU column) paired with any buyer-facing description produce **candidate** aliases with `source='HISTORICAL_PDF'`, confidence 0.85, `confirmations=0`. **Prices from these documents are never used as prices**; they may populate `customer_item_history.last_price` as reference only (ADR from spec).

### 14.8 Manual catalog search in the workbench

`GET /v1/catalog/search?q=&attrs=&customerId=` runs stage 1 + tiered retrieval without rerank and returns 20 results with attribute chips; p95 < 200 ms.

---

## 15. Pricing, units and the rule engine

All of this lives in `packages/pricing` as pure functions over `Decimal`. The backend `pricing` module only gathers inputs and stores outputs. **Branch coverage 100% is required for this package.**

### 15.1 Types

```typescript
type Dec = string; // decimal string at boundaries; Decimal inside

interface ItemPricingData {
  catalogItemId: string; baseUom: string;
  conversions: { uom: string; factor: Dec; sellable: boolean }[];
  listPrice: Dec | null; standardCost: Dec | null; costUpdatedAt: string | null;
  categoryCode: string | null; isActive: boolean;
}
interface LiveItem { erpItemId: string; unitPrice?: Dec; priceUom?: string; unitCost?: Dec;
  qtyAvailable?: Dec; byWarehouse?: { code: string; qty: Dec }[]; isActive: boolean; validUoms: string[] }
interface LiveCommercialSnapshot { at: string; live: boolean; items: Record<string, LiveItem>;
  customer?: { creditLimit?: Dec; openBalance?: Dec; openOrders?: Dec; creditHold: boolean } }
```

### 15.2 Unit conversion: `convertUnits(item, requestedQty, requestedUom)`

1. Normalise `requestedUom` (null → item base unit, flag `UOM_ASSUMED`).
2. If `requestedUom` is sellable for the item → no conversion.
3. Else convert requested quantity to base units: `baseQty = qty × factor(requestedUom)`. Unknown requested unit → exception `UOM_UNKNOWN` (critical), no conversion, keep the line in the requested unit for the rep.
4. Choose the sellable unit: the smallest sellable unit whose factor divides `baseQty` exactly; if none, the smallest sellable unit and round **up**: `sellQty = ceil(baseQty / factor)`.
5. Rounded up → `BROKEN_PACK_WARNING` (warning) with `requested`, `delivered` base quantities. Exact → `UOM_CONVERSION_APPLIED` (info).
6. Never return a delivered base quantity smaller than requested (property test).

Ambiguous codes: `M` (thousand vs metre) and `C` (hundred) resolve only against the item's own unit set; if both meanings are plausible or neither exists → `UOM_AMBIGUOUS` (critical).

### 15.3 Price resolution: `resolvePrice(item, customer, sellQty, sellUom, live, rules, today)`

Order (first hit wins):
1. **Live ERP contract price** for this customer and item (`live.items[x].unitPrice`), converted to the sell unit if quoted per a different unit.
2. **Local rule, item + customer**.
3. **Local rule, category + customer**.
4. **Local rule, customer-wide** (`catalog_item_id` and `category_code` NULL).
5. **Local rule, tenant default** (`customer_id` NULL).
6. **Catalog volume tier** (from `QTY_BREAK` rules imported as catalog tiers).
7. **Catalog base** (`list_price` converted to the sell unit).
8. None → `NO_PRICE` (critical); rep must enter a price (`price_source='MANUAL'`).

Within a level: only rules effective on `today`; lowest `priority` wins; ties broken by most specific, then newest. Return `{unitPrice, source, sourceRef, explanation}` — the explanation is shown in the workbench ("Rule R-12: 15% off list $40.00").

Cost for margin: live cost if present, else `standard_cost` converted to the sell unit; missing cost → margin `null`, exception `NO_COST` (warning).

### 15.4 Rule payload schemas

| `rule_type` | Payload | Result |
| --- | --- | --- |
| `FIXED_PRICE` | `{ "unit_price": "12.50", "uom": "EA" }` | That price per unit (converted if the sell unit differs) |
| `PCT_OFF_LIST` | `{ "pct": "15" }` | `list × (1 − pct/100)` |
| `COST_PLUS_PCT` | `{ "pct": "25", "cost_basis": "standard" }` (or `"live"`) | `cost × (1 + pct/100)` |
| `QTY_BREAK` | `{ "uom":"EA", "breaks":[{"min_qty":"1","unit_price":"2.00"},{"min_qty":"100","unit_price":"1.80"}] }` | Highest break with `min_qty ≤ base qty in the break's unit` |
| `PRICE_LEVEL` | `{ "level": "Wholesale", "pct": "-10" }` | For ERPs exposing price levels as a percent; per-item level prices come from the live call |

Each payload has a Zod schema; invalid payloads cannot be saved. Admins can test a rule against a sample line (`POST /v1/price-rules/test`) before saving.

### 15.5 Line and totals

- `extended = round_half_up(sellQty × unitPrice, 2)`.
- `margin = (unitPrice − unitCost) / unitPrice` to 6 dp; `null` if no cost or price is 0.
- Freight: `flat` → that amount; `pct` → `round_half_up(subtotal × pct/100, 2)`. Freight is a line with `is_freight=true` and no margin.
- `subtotal = Σ extended (non-freight)`, `total = subtotal + freight`; blended margin = `Σ(unitPrice−unitCost)×qty / Σ unitPrice×qty` over lines with cost.
- Tax: not computed by Counterdesk. The quote states "Tax not included" unless the ERP returns a tax amount on the dry run (phase 2), in which case it is shown as returned. *Confirm per-ERP whether a dry-run tax calculation is available.*
- Currency: one currency per tenant in v1 (USD); region packs add others.
- Rounding policy must match each connected ERP before write-back is enabled (test on the bench).

### 15.6 Exceptions catalog

| Code | Severity | Level | Trigger | Blocks submit? |
| --- | --- | --- | --- | --- |
| `CUSTOMER_UNKNOWN` | critical | header | No customer resolved | Yes until chosen |
| `CRITICAL_CREDIT_HOLD` | critical | header | Hold flag, or `openBalance + openOrders + total > creditLimit` | Needs manager approval |
| `MARGIN_FLOOR_BREACH` | critical | line/header | Margin below floor (category floor else tenant floor) | Needs manager approval |
| `NO_PRICE` | critical | line | No price resolved | Yes until priced |
| `UOM_UNKNOWN`, `UOM_AMBIGUOUS` | critical | line | 15.2 | Yes until resolved |
| `ITEM_INACTIVE` | critical | line | Shadow or live says inactive/replaced | Yes until replaced |
| `LOW_SKU_CONFIDENCE` | warning / critical | line | Confidence < green threshold; critical on attribute conflict | Critical blocks |
| `UNMATCHED_LINE` | critical | line | No candidate | Yes (match or remove) |
| `BROKEN_PACK_WARNING` | warning | line | Rounded up to full pack | No |
| `UOM_CONVERSION_APPLIED`, `UOM_ASSUMED` | info / warning | line | 15.2 | No |
| `STALE_COST_ALERT` | warning | line | Cost older than `cost.stale.days` in a volatile category | No |
| `NO_COST` | warning | line | Margin cannot be computed | No |
| `QTY_ANOMALY` | warning | line | Qty > multiplier × customer average (min 3 prior orders) | No |
| `MISSING_QTY` | critical | line | Quantity absent | Yes |
| `INSUFFICIENT_STOCK` | warning | line | Live available < base qty | No |
| `PRICES_NOT_LIVE` | info / warning | header | No live snapshot (CSV tenant or connector offline) | No |
| `MISSING_REQUIRED_FIELDS` | warning | header | No ship-to / date where tenant requires them | Tenant-configurable |
| `SCAN_SOURCE` | info | line | Line read from an image | No |
| `DUPLICATE_LINE` | warning | line | Same item twice | No |
| `QUOTE_EXPIRED` | warning | order | PO after validity date | — (Order Desk) |
| `PRICE_BELOW_QUOTE` | critical | order line | PO price < quoted price | Yes (Order Desk) |
| `SHIP_TO_CHANGED`, `QTY_CHANGED`, `NEW_LINE`, `MISSING_LINE` | warning | order | Order comparison | Rep resolves |

Rules are code predicates registered by code; thresholds come from `thresholds`; each produces `{code, severity, lineId?, message, data}`. Rules re-run on every edit (server-side) and the full set is replaced atomically.

### 15.7 Test vectors (implement first, keep forever)

| Case | Input | Expected |
| --- | --- | --- |
| Clean conversion | 24 EA; item sold BX of 12 @ $18.00/BX | 2 BX; $36.00; `UOM_CONVERSION_APPLIED` |
| Broken pack | 18 EA; same item | 2 BX; $36.00; `BROKEN_PACK_WARNING` (requested 18, delivered 24) |
| Hundred unit | 5 C @ $12.00/C; base EA, C=100 sellable | 5 C (500 EA); $60.00 |
| Percent off list | list $40.00; 15% off | $34.00 |
| Cost plus | cost $8.00; +25% | $10.00; margin 20.000000% |
| Quantity break | qty 250 EA; breaks 1→$2.00, 100→$1.80, 500→$1.50 | $1.80; $450.00 |
| Margin floor | price $10.00; cost $7.50; floor 30% | margin 25%; `MARGIN_FLOOR_BREACH` |
| Rounding | 3 @ $0.3333 | $1.00 |
| Credit | limit $50,000; balance $42,000; open orders $5,000; quote $4,000 | exposure $51,000; `CRITICAL_CREDIT_HOLD` |
| Quantity anomaly | avg 40 over 5 orders; requested 400; multiplier 3 | `QTY_ANOMALY` |
| Ambiguous unit | `M` on item with units EA, BX only | `UOM_AMBIGUOUS` |
| Live wins | live contract $9.10; local rule $9.50 | $9.10, source ERP_CONTRACT |
| Expired rule | rule effective_to yesterday | ignored |
| Freight pct | subtotal $1,234.56; freight 5% | $61.73; total $1,296.29 |

Property tests (fast-check): totals equal sum of lines; delivered base qty ≥ requested; repricing unchanged input is identical; no function returns a JS `number` for money; conversion round-trips (sell → base → sell) are stable.

---

## 16. Quotations, versions, PDFs and sending

### 16.1 Creation

Job 7 creates `quotations` (number from a per-tenant sequence table with `SELECT … FOR UPDATE`, format configurable, default `Q-YYYY-NNNNNN`), `quote_versions` v1 `draft` with header snapshot (customer name/ref, contact, ship-to, terms, validity = today + tenant default), and `quote_lines` with full snapshots. Unmatched lines are still created (no item, `UNMATCHED_LINE`).

### 16.2 Editing protocol

- Every edit endpoint takes `rowVersion`; the server checks `quote_versions.row_version`, applies the change, recomputes the affected line(s), totals and **all** exceptions, increments `row_version`, and returns the full recomputed version (lines + totals + exceptions).
- Stale `rowVersion` → `409 VERSION_CONFLICT` with the current state.
- Edits allowed only while `frozen_at IS NULL`.
- Changing the item on a line refreshes its snapshots from the shadow catalog (and the live snapshot for that item if prices are live: one small live call batched per edit burst, debounced 1 s server-side).
- "Refresh live" re-runs the batched live call for all lines; changed prices are highlighted.
- A soft lock (`viewing` presence over sockets) shows who else is in the quote; it is advisory only.

### 16.3 Submit and approve

- `POST /quotes/:id/submit {rowVersion}`: block if any blocking exception (15.6). If critical exceptions requiring approval exist → `awaiting_approval` and managers are notified; else → `approved` (rep self-approves). Freeze the version (`frozen_at`).
- Manager `approve {note}` → `approved`; `reject {note}` → `in_review`, unfreeze **by creating version n+1** (frozen versions are never unfrozen).
- On approval: learning (14.6) runs as a job; `render.pdf` is enqueued.

### 16.4 PDF rendering (ADR-007)

- API builds `QuotePdfModel` from the frozen version (all values preformatted strings), plus branding (logo presigned URL, colours, terms text, footer).
- Sidecar renders a Jinja2 template (autoescape on) with WeasyPrint to PDF: header with logo and quote number, customer and ship-to block, line table with repeating header on each page, totals, terms, validity, "Tax not included" note, page numbers.
- Output stored at `quotes/<tenant>/<quote>/<version>.pdf`; SHA-256 recorded; the PDF is immutable.
- Templates are versioned in the sidecar; the template version is stored with the PDF. Tenants choose between 2–3 layouts and set colours/logo/terms; no free-form HTML from tenants.
- Golden PDF snapshot tests compare text extraction and page count for fixed inputs.

### 16.5 Sending (ADR-014)

Primary path (phase 1):
1. Rep clicks **Copy reply**: the clipboard receives a short reply (greeting, summary "Quote Q-… for N lines, total $X, valid until D", line exceptions the buyer must know such as lead times and pack roundings, signature) in plain text and HTML.
2. Rep clicks **Download PDF**.
3. Rep opens the buyer's original email in their own mail client, hits Reply, pastes, attaches. The thread is preserved because the rep replied to the original.
4. Rep clicks **Mark as sent** (or Counterdesk detects the sent reply in phase 2 via the connected mailbox and marks it automatically). Version → `sent`; follow-ups scheduled.

Optional path (feature flag `eml_draft`, per tenant): **Open draft** downloads an `.eml` with `To` (buyer), `Subject: Re: <original>`, `In-Reply-To` and `References` from the stored IDs, body, PDF attachment, and `X-Unsent: 1`. Enable for a tenant only after testing in the mail clients that tenant uses; behaviour varies across clients (*Unverified per client; test matrix in M4*).

Phase 2 (connected Microsoft 365 mailbox): **Send** creates a reply draft in the rep's mailbox via the provider API (reply to the original message ID), attaches the PDF, and either opens it for the rep or sends on click — the rep's own mailbox, never a Counterdesk domain.

### 16.6 Revisions

A `QUOTE_REVISION` message linked to a quote produces a new extraction; the system diffs lines against the latest sent version (by matched item, then raw text) and creates version n+1 `draft` with changes highlighted (`added`, `removed`, `qty_changed`). Live prices are refreshed.

### 16.7 Clarification

`POST /rfqs/:id/clarify` drafts a short question listing missing fields and ambiguous lines (model task `draft_clarification`, constrained to facts from the request). Rep edits and sends from their client (copy) or via connected mailbox. Request moves to `needs_buyer`; the buyer's reply re-enters via thread linking and re-runs extraction for the affected lines.

### 16.8 Outcomes

Quote outcome is set by: Order Desk linking a PO (`won`), rep action (`won`/`lost` + reason list), or nightly expiry after validity (`expired`). Outcomes feed win-rate reports and follow-up cancellation.

---

## 17. ERP integration

### 17.1 Connector contract (packages/connectors)

```typescript
export interface ErpConnector {
  readonly provider: 'CSV' | 'QBD_CONDUCTOR' | 'NETSUITE' | 'INTUIT' | 'ODOO' | 'ACUMATICA' | 'BC_ONLINE';
  readonly capabilities: {
    livePrice: boolean; liveStock: boolean; liveCredit: boolean;
    writeEstimate: boolean; writeSalesOrder: boolean; dryRun: 'native' | 'emulated';
    webhooks: boolean; customerPrices: 'per_item' | 'price_levels' | 'none';
    maxTenantConcurrency: number;
  };
  health(ctx: ConnCtx): Promise<HealthReport>;
  syncCatalog(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CatalogPage>;
  syncCustomers(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<CustomerPage>;
  syncPriceRules?(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<PriceRulePage>;
  syncVendors?(ctx: ConnCtx, cursor: SyncCursor | null): AsyncIterable<VendorPage>;
  getLiveSnapshot(ctx: ConnCtx, req: { erpCustomerId: string; erpItemIds: string[] }): Promise<LiveCommercialSnapshot>;
  dryRun(ctx: ConnCtx, doc: DraftErpDocument): Promise<ValidationReport>;
  findByReference(ctx: ConnCtx, docType: DocType, reference: string): Promise<ErpDocRef | null>;
  write(ctx: ConnCtx, doc: DraftErpDocument, idempotencyKey: string): Promise<ErpWriteResult>;
  handleWebhook?(ctx: ConnCtx, payload: unknown): Promise<ChangeSet>;
}

export interface DraftErpDocument {
  docType: 'ESTIMATE' | 'SALES_ORDER';
  reference: string;            // our quote number + version, written to a searchable ERP field
  erpCustomerId: string; shipToRef?: string; date: string; expiry?: string;
  memo?: string; buyerPo?: string;
  lines: { erpItemId: string; qty: string; uom: string; unitPrice: string; description?: string }[];
  freight?: { erpItemId: string; amount: string };
}
```

The registry resolves a tenant's connector; credentials are decrypted only inside `erp`. The shared connector test suite (17.10) must pass for every implementation.

### 17.2 Sync engine

- Initial full sync per entity → upsert shadow tables; items missing from a full sync are marked inactive (never deleted, ADR-013 snapshots protect history).
- Delta: webhook/CDC where available (Intuit, NetSuite with SuiteScript user events if installed, Business Central webhooks); otherwise modified-since polling at a per-provider interval (QuickBooks Desktop: every 15–60 min, tenant-configurable).
- Each run writes `sync_runs`; cursors move only after a page is committed.
- Changed items re-enter enrichment/embedding; aliases pointing at now-inactive items are flagged (and re-pointed if `superseded_by` is known).
- Sync and live calls share the per-tenant ERP lock; sync yields between pages so live calls are not starved (live calls get priority via a separate BullMQ queue with higher priority).

### 17.3 Live snapshot

One call per draft (and per "Refresh live"), batched for all matched items and the customer. Result is stored with the version (`prices_live`, `live_snapshot_at`) and used for pricing and rules. The live snapshot also returns each item's active flag and valid units, catching stale shadow data before pricing. Connector offline → shadow values, `PRICES_NOT_LIVE` warning, never a hard failure.

### 17.4 Write-back algorithm (ADR-019)

1. Preconditions: version `approved` or `sent`; user has permission; tenant connection healthy.
2. Build `DraftErpDocument` from the **frozen** version.
3. `idempotencyKey = sha256(tenantId | quotationId | version | docType)`.
4. Insert `erp_writeback_logs` `PENDING`; on unique conflict load the existing row: `SUCCESS` → return it; `PENDING` older than lock TTL → continue as recovery; `FAILED` → allow retry by an explicit user action only.
5. Acquire tenant ERP lock.
6. `dryRun` → on failure store reasons, `FAILED`, return user-fixable errors to the workbench.
7. `findByReference(reference)` → if found: `SUCCESS` with that ID (a previous attempt succeeded).
8. `write`.
9. On success: store ERP ID, `SUCCESS`, audit, socket `erp.writeback`.
10. On timeout/unknown error: step 7 again; if found → `SUCCESS`; else retry with backoff (max 3); after the last attempt → `NEEDS_REVIEW`, admin alerted, nothing further automatic.

### 17.5 Error taxonomy

| Class | Examples | Handling |
| --- | --- | --- |
| Retryable | Timeout, busy, rate limit, file locked by backup | Backoff + step 7 before retry |
| User-fixable | Inactive item, unit not in item's set, missing tax code, field too long, customer on hold (ERP-enforced) | Show on draft; no retry |
| Connection | Host off, QuickBooks closed, Web Connector stopped, token expired | `PRICES_NOT_LIVE`; admin alert with fix guide; queue writes |
| Fatal | Auth revoked, unsupported version | Stop syncs for tenant; admin alert |

Each connector maps its native errors to these classes in one table, unit-tested.

### 17.6 QuickBooks Desktop Enterprise via Conductor (first connector)

Verified: Conductor costs $49 per company file per month; the computer running QuickBooks must be on with QuickBooks and the Web Connector running; QuickBooks processes one request per company file at a time.

| Topic | Implementation |
| --- | --- |
| Setup | Conductor guided auth flow for the customer's ERP owner; store the Conductor end-user/connection id encrypted; route in `platform.external_routes` |
| Concurrency | `maxTenantConcurrency = 1` |
| Items | Inventory, non-inventory, service, inventory assembly, group items; unit-of-measure sets (when enabled); sales tax codes; sites (Advanced Inventory) |
| Customers | Customers and jobs (jobs map to ship-to or sub-account per tenant choice), price levels, credit limit, balance, terms |
| Prices | Price levels (fixed % or per-item) from the API; Advanced Pricing rules are not assumed to be readable → modelled as local rules entered at onboarding |
| Live call | Batched item query by IDs + customer query; stock by site when Advanced Inventory is on |
| Documents | Estimate (quote) and Sales Order; reference written to a searchable field (e.g., `RefNumber` or memo — confirm which is filterable in Conductor) |
| Dry run | Emulated: active items, unit in the item's set, tax code present, customer active, field lengths |
| Errors | Map Conductor error codes to 17.5 |
| Bench | Windows VM with QuickBooks Desktop Enterprise and a sample company file; tests for: closed company file, single-user mode, backup in progress, modal dialog, long-running request |

*SDK method names, filters and field limits must be taken from Conductor's documentation during M6; none are assumed here.*

### 17.7 Intuit (QuickBooks Online and Intuit Enterprise Suite)

Verified: writes ("Core") are not metered; reads ("CorePlus") are: Builder is free up to 500,000 reads per month and then blocked; Silver is $300/month with 1M included and overage $3.50 per 1,000 up to 10M; Gold $1,700 with 10M; Platinum $4,500 with 75M; Gold and Platinum are not self-serve.

| Rule | Implementation |
| --- | --- |
| Sync | Webhooks → change-data-capture fetch for the changed entities; no timed polling; reconciliation only after a detected webhook gap (confirm CDC lookback/limits in Intuit docs) |
| Initial load | Paged queries (up to 1,000 per page) |
| Live | One batched item query (`Id IN (...)`) + one customer query per draft |
| Metering | Count reads per tenant per day in `usage_meters` (`erp_reads`); app-wide total alert at 70% of the allowance |
| Tier | Silver before the first paid Intuit tenant; request Gold when forecast passes ~700,000/month |
| IES | Same API family; multi-entity and inventory features (lots, locations, landed cost) mapped where present; verify per-feature API availability before relying on it |

Budget estimate (Assumption): 100 requests/day × 3 reads × 22 days + 300 sync reads ≈ 6,900 reads per tenant per month → about 72 tenants inside 500,000, about 144 inside Silver's 1M.

### 17.8 NetSuite

Spec (confirm before building): account-wide concurrency of 5/15/20 by service tier, +10 per SuiteCloud Plus licence; exceeding returns HTTP 429.

- Token-based auth; SuiteQL for reads; REST record API for writes; a small RESTlet for batched pricing (item pricing by customer price level and quantity) if SuiteQL cannot express it.
- `maxTenantConcurrency = 2` (3 on top tiers) to leave room for the customer's other integrations.
- Estimates and sales orders with `externalId` = reference (native idempotency for upserts — verify).

### 17.9 Odoo, Acumatica, Business Central (on signed demand)

| ERP | Notes |
| --- | --- |
| Odoo | JSON-RPC/XML-RPC (or REST on newer versions); pricelists → local rules or live `pricelist` computation; `sale.order` in draft state (true draft exists) |
| Acumatica | Contract-based REST API; licence-based request limits — research before building |
| Business Central (online, inbound leads only) | API v2.0 + OData; Spec: 5 concurrent requests per user, 6,000 requests per 5 minutes, webhook subscriptions expire after 3 days → renew every 48 h; sales quotes exist natively |

### 17.10 Shared connector test suite

Runs against every connector (CSV and fakes in CI; real systems on the staging bench):
- Full sync twice → second run changes nothing.
- Delta after one item change → exactly that item updated.
- Live snapshot for 50 items returns in one logical call; inactive item flagged.
- Dry run rejects an inactive item and an invalid unit.
- Same write twice with one key → one ERP document.
- Write with simulated timeout after the ERP committed → one ERP document, log `SUCCESS`.
- Health reports each failure class correctly.

### 17.11 CSV connector (phase 1)

Implements the contract over uploaded files: sync = re-import; live = shadow values (`live: false`); dry run = internal checks; write = PDF + export file (CSV/XLSX in the tenant's ERP import format if known). Proves the contract before any real ERP.

---

## 18. Order Desk

Phase 2. A `PURCHASE_ORDER` message runs jobs 2–6 (extraction and matching), then `orders.compare`:

1. Link to a quote: our quote number in the PO → that quotation's latest **sent** version; else same customer + line overlap ≥ 60% by matched item among quotes sent in the last 120 days; else unlinked.
2. Compare by **resolved item**, never by description. Sum quantities per item in base units on both sides.
3. Differences: `QTY_CHANGED`, `NEW_LINE` (in PO, not quote), `MISSING_LINE` (in quote, not PO), `PRICE_BELOW_QUOTE` (critical), price above quote (info; tenant setting: honour quoted price or accept), `SHIP_TO_CHANGED`, `QUOTE_EXPIRED`.
4. New lines are priced normally.
5. Rep resolves each difference (accept PO / keep quote / edit), then approves → sales order written via 17.4 with `docType=SALES_ORDER`, `buyerPo` set.
6. Order acknowledgement drafted for the buyer (copy or connected-mailbox reply).
7. Quote outcome → `won`; follow-ups cancelled.

Unlinked POs become a sales-order draft priced from scratch with the same review flow.

---

## 19. Follow-ups

- On `sent`: schedule steps at day 3, 7 and 14 (tenant-configurable; business days in tenant timezone).
- `followups.tick` (every 15 min) finds due steps → drafts the follow-up (template with quote summary; model only for a one-line personalised opener, optional) → notifies the rep; auto-send only if the tenant enables it **and** a connected mailbox exists.
- Cancel all remaining steps on: any inbound message in the thread, a linked PO, outcome set, rep cancel.
- Follow-up messages are logged on the quotation timeline.

---

## 20. Source Desk (vendor requests)

Phase 3.

1. In the workbench the rep selects lines (non-stock, short stock, or unmatched) → **Request vendor prices**.
2. Choose vendors (suggested from `vendors.preferred_categories` and past vendor quotes for the item), set needed-by date.
3. System creates `vendor_requests` + `vendor_request_lines` and drafts one email per vendor with a structured table (line ref `VR-<id>-<n>`, item, spec, qty, unit, need-by). Rep sends (copy or connected mailbox).
4. Vendor replies are classified `VENDOR_REPLY` via thread link or sender; extraction maps reply lines to request lines by ref, else by item/description; captures unit price, unit, lead time, minimum order quantity, validity.
5. Comparison view per line: vendors side by side with landed unit cost (price + optional freight allocation), lead time, MOQ.
6. Rep selects a vendor per line → customer price = `cost × (1 + markup)` or target margin, computed in `pricing` (`price_source='VENDOR_QUOTE'`, source ref = vendor quote id); lead time copied to the quote line.
7. Vendor quotes are stored for reuse and history.

---

## 21. Insights and reports

Phase 2. Read models built as SQL views/materialised views refreshed every 15 minutes (or a read replica later).

| Metric | Definition |
| --- | --- |
| Turnaround | `sent_at − rfq.received_at` per quote; median and p90 by rep, customer, week |
| Time to draft | `drafted_at − received_at` |
| Review time | `approved_at − first opened` |
| Line accuracy (live) | Lines approved with the draft's chosen item unchanged ÷ all approved matched lines |
| Touchless rate | Versions approved with zero line edits ÷ approved versions |
| Win rate | Won ÷ (won + lost + expired) by customer, rep, size band, turnaround band |
| Quote value and margin | Sum and blended margin of sent quotes |
| Exceptions | Count by code; approvals per manager |
| Volume | Requests, document units, lines by channel |
| Cost | Model cost per document unit and per line |

Screens: overview dashboard, rep workload, accuracy trend, turnaround vs win rate. Export to CSV.

---

## 22. Copilot

Phase 4. A chat panel answering questions over the tenant's shadow data and documents, with guarded actions.

- Tools (read): search catalog, item detail, customer summary, open quotes, order history (from shadow), SOP/document search (RAG over uploaded files, chunked and embedded per tenant).
- Tools (write, confirmation required): create draft quote from a list, add line to a quote, schedule follow-up. Each write shows a preview and requires an explicit click; executes through the same services and permission checks as the UI.
- All tool calls run inside `withTenant`; the model never sees other tenants; prices are always computed by `pricing`.
- Every conversation and tool call is audited; no autonomous sends.

---

## 23. Admin, audit, metering, billing, export and deletion

### 23.1 Admin screens and tools

Health (connector, queues, sidecar, mail intake last-seen), failed jobs with error and replay, sync runs, alias manager, thresholds, users, mailboxes (intake address, redirect check status), branding, feature flags (per tenant, admin-only for some), support impersonation (phase 2: read-only, time-boxed, audited, requires the tenant admin's toggle).

### 23.2 Audit

`audit_events` for: logins, user/role changes, settings and thresholds, price rules, alias edits, every status transition, approvals with notes, sends, ERP writes (with request/response references), exports, replays, support access. Append-only (no update/delete grant). Searchable by entity, actor, date.

### 23.3 Metering

On `drafted`: add `ceil(lines/50)` to `document_units` (min 1) and `lines` for the month (ADR-016). Model cost from `llm_calls`; ERP reads per tenant. Plan limits: soft warning at 80%, overage recorded (no hard stop during a pilot).

### 23.4 Billing (phase 2)

Subscription billing through a payment provider (e.g., Stripe): plan, seats not counted (document units are), monthly overage invoice item from `usage_meters`. Webhooks resolve tenant via `platform.external_routes('billing', customerId)`. Suspension only after a grace period; data is never deleted for non-payment without the contract process.

### 23.5 Export

`POST /v1/exports` → job builds a ZIP: CSVs for customers, catalog (as held), aliases, price rules, quotes (versions and lines), orders, audit; PDFs of sent quotes; a README describing columns. Presigned download for 24 hours; audited.

### 23.6 Tenant deletion

Admin request + confirmation by email → status `deleting` → job deletes tenant rows table by table under `withTenant`, storage prefixes, Redis keys, platform rows, external routes; certificate of deletion stored outside the tenant; backups expire on schedule.

---

## 24. Front end

### 24.1 Stack and structure

React 19, TypeScript strict, Tailwind; TanStack Query for server state; TanStack Table (headless) + TanStack Virtual for the line grid; `pdf.js` for PDFs; a small sheet renderer for spreadsheets; DOMPurify for email HTML; `socket.io-client`; React Router. Keep the existing build tool until M6 (ADR-020), then Vite.

```text
frontend/src/
  app/            router, providers, error boundary, auth gate
  routes/         inbox, rfq/:id (workbench), quote/:id/preview, approvals, followups,
                  sourcing, orders/:id, catalog, customers, aliases, price-rules,
                  reports, settings/*, admin/*, onboarding/*
  features/       workbench/, inbox/, onboarding/, orders/, sourcing/, admin/, reports/
  components/     grid/, source-viewer/, exception-panel/, hotkeys/, forms/, badges/
  api/            typed client generated from packages/contracts (one function per endpoint)
  lib/            socket, auth, permissions (shared map), decimal formatting, dates
```

### 24.2 Rules

- The client never computes money. It formats decimal strings (`Intl.NumberFormat` on strings via a safe formatter) and sends edits; the server returns recomputed state (16.2).
- Server state is the truth; sockets only invalidate queries (`rfq.updated {id}` → refetch).
- Every action available by keyboard; focus is never lost after an edit; screen-reader labels on all controls.
- Desktop-first at ≥ 1,280 px; manager views (approvals, reports) usable on mobile read-only.
- Email HTML is sanitised and rendered in a sandboxed iframe without scripts or remote images.

### 24.3 Screens

| Screen | Contents | Key actions |
| --- | --- | --- |
| Sign-in / MFA | Email, password, TOTP | — |
| Inbox | Table: received, customer, subject, intent, lines, value, exceptions (critical/warning counts), owner, status, age; filters (status, owner, customer, exception), search; tabs: To review, Awaiting approval, Needs buyer, Sent, Failed, Duplicates | Open, assign, bulk assign |
| Workbench | Left: source viewer (email body, attachments as tabs, page/sheet navigation, highlight of the selected line's source). Right: header panel, line grid, exception panel, totals bar, activity strip | Edit, swap alternative, search catalog, refresh live, add/remove lines, add freight, clarify, submit |
| Quote preview | Rendered PDF, version selector, send helpers | Copy reply, Download PDF, Open draft (flag), Mark sent, Write to ERP (phase 2), New version |
| Approvals | Queue of versions with critical exceptions; reason, numbers, customer history | Approve with note, Reject with note |
| Order review | PO vs quote side by side, differences list | Resolve each, approve, write sales order |
| Follow-ups | Due today, upcoming, history | Send/copy, skip, cancel |
| Sourcing board | Lines awaiting vendor prices, requests sent, replies, comparison | Request, pick vendor, apply markup |
| Customers | List; detail with contacts, ship-tos, price rules, credit (cached/live), history, aliases | Edit contacts, add rule |
| Catalog | Search with attribute chips; item detail (units, specs with provenance, stock snapshot, aliases) | Correct specs (admin) |
| Alias manager | Filters: status, source, customer; conflicts first | Approve, retire, re-point, export |
| Price rules | List by customer/category; editor per rule type; tester | Create, edit, test |
| Reports | 21 | Filter, export |
| Onboarding wizard | Steps: company and branding → catalog upload and mapping → price list → history PDFs → intake address and redirect test → thresholds → invite users → test request | — |
| Settings | Users, mailboxes, connectors, thresholds, branding, quote defaults, feature flags, billing | — |
| Admin | Health, failed jobs, sync runs, audit, exports | Replay, export |

### 24.4 Workbench line grid

Columns: line #, buyer text (truncated, full on hover), matched SKU + name, confidence marker, requested qty/unit, sell qty/unit + conversion badge, unit price + price-source tag, extended, margin %, stock (live/cached marker), lead time, exceptions icons.

Row states: green / yellow / red per 14.5 and 15.6; edited (dot); unmatched (red stripe).

Popover per row: top-3 alternatives with differing attributes highlighted; "Search catalog" box; price explanation; conversion explanation; source reference ("Sheet BOM, row 37" / "Page 2").

### 24.5 Keyboard map

| Key | Action |
| --- | --- |
| `J` / `K` | Next / previous line |
| `E` / `Shift+E` | Next / previous exception |
| `1` `2` `3` | Swap to alternative 1–3 |
| `/` | Catalog search for the current line |
| `Enter` | Edit focused cell; `Esc` cancels |
| `Q` | Edit quantity |
| `U` | Edit unit |
| `P` | Edit price (manual price requires a reason) |
| `Del` | Remove line (with undo) |
| `R` | Refresh live prices |
| `Ctrl+Z` / `Ctrl+Shift+Z` | Undo / redo (server-confirmed) |
| `Ctrl+Enter` | Submit |
| `?` | Shortcut help |

Hotkeys are disabled while a text input has focus (except `Esc`, `Ctrl+Enter`).

### 24.6 Design system

Small internal component set (buttons, inputs, select, table, badge, popover, dialog, toast, tabs) on Tailwind tokens; dense data layout (13–14 px body in the grid); colour meaning reserved for status (green/yellow/red) and never used decoratively; WCAG AA contrast.

---

## 25. API specification

### 25.1 Conventions

- Base path `/v1`; JSON; cookie session; CSRF header on writes; tenant from session only.
- `Idempotency-Key` header accepted on all POSTs; stored 24 h per tenant in Redis; replays return the stored response.
- Optimistic concurrency via `rowVersion` on quote edits.
- Errors: `{ "error": { "code": "VERSION_CONFLICT", "message": "…", "details": {…}, "requestId": "…" } }`.
- Lists: cursor pagination `?cursor=&limit=` (max 100), `nextCursor` in the response.
- Money and quantities: decimal strings.
- Rate limits per session and per tenant (Redis token bucket); login stricter.

### 25.2 Error codes

`UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_FAILED`, `VERSION_CONFLICT`, `INVALID_TRANSITION`, `BLOCKING_EXCEPTIONS`, `ERP_UNAVAILABLE`, `ERP_VALIDATION_FAILED`, `RATE_LIMITED`, `PLAN_LIMIT`, `INTERNAL`.

### 25.3 Endpoints

| Area | Method and path | Notes |
| --- | --- | --- |
| Auth | `POST /auth/login`, `POST /auth/mfa`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/password/reset-request`, `POST /auth/password/reset` | `me` returns user, role, permissions, tenant settings subset |
| Webhooks | `POST /webhooks/inbound-mail`, `/webhooks/graph`, `/webhooks/gmail`, `/webhooks/meta`, `/webhooks/intuit`, `/webhooks/billing` | Signature-verified, no session; tenant via platform functions |
| Uploads | `POST /rfqs/upload`, `POST /rfqs/upload/:id/complete` | Presigned PUTs |
| Requests | `GET /rfqs`, `GET /rfqs/:id`, `GET /rfqs/:id/source/:attachmentId`, `POST /rfqs/:id/assign`, `POST /rfqs/:id/clarify`, `POST /rfqs/:id/close` | |
| Quotes | `GET /quotes/:id` (current version), `GET /quotes/:id/versions`, `GET /quotes/:id/versions/:v` | |
| Quote edits | `PATCH /quotes/:id/header`, `PATCH /quotes/:id/lines/:lineId`, `POST /quotes/:id/lines`, `DELETE /quotes/:id/lines/:lineId`, `POST /quotes/:id/lines/:lineId/swap {catalogItemId}`, `POST /quotes/:id/refresh-live` | All take `rowVersion`; all return the full recomputed version |
| Quote flow | `POST /quotes/:id/submit`, `/approve`, `/reject`, `/new-version`, `/mark-sent`, `/outcome {outcome, reason}` (won or lost) | |
| Send helpers | `POST /quotes/:id/render` → PDF URL; `GET /quotes/:id/reply-text`; `GET /quotes/:id/eml` (flag) | |
| ERP | `POST /quotes/:id/write {docType}`, `GET /quotes/:id/writes`, `POST /erp/connect/:provider`, `POST /erp/sync {entity?}`, `GET /erp/sync-runs`, `GET /erp/health` | |
| Orders | `GET /orders/:id`, `POST /orders/:id/resolve`, `POST /orders/:id/approve`, `POST /orders/:id/write` | |
| Follow-ups | `GET /followups`, `POST /followups/:id/skip`, `/cancel`, `/mark-sent` | |
| Sourcing | `POST /quotes/:id/vendor-requests`, `GET /vendor-requests/:id`, `POST /vendor-quotes/:id/apply` | |
| Catalog | `GET /catalog/search`, `GET /catalog/items/:id`, `PATCH /catalog/items/:id/specs`, `POST /catalog/imports`, `GET /catalog/imports/:id`, `POST /catalog/imports/:id/confirm-mapping` | |
| Customers | `GET /customers`, `GET /customers/:id`, `POST /customers/:id/contacts` | |
| Price rules | `GET/POST/PATCH/DELETE /price-rules`, `POST /price-rules/test` | |
| Aliases | `GET /aliases`, `PATCH /aliases/:id`, `POST /aliases/bootstrap` | |
| Settings | `GET/PATCH /settings`, `GET/PATCH /thresholds`, `GET/POST/PATCH /users`, `GET/POST /mailboxes`, `POST /mailboxes/:id/test` | |
| Reports | `GET /reports/:name?from=&to=&groupBy=` | |
| Admin | `GET /admin/health`, `GET /admin/failed-jobs`, `POST /admin/rfqs/:id/replay`, `GET /audit`, `POST /exports`, `GET /exports/:id` | |

### 25.4 Socket events

Namespace `/events`; handshake authenticated by the session cookie; server joins the socket to `tenant:<tenantId>` and `user:<userId>` from the session only. Events carry IDs only: `rfq.new`, `rfq.updated`, `quote.updated`, `quote.viewing`, `approval.requested`, `sync.progress`, `erp.writeback`, `followup.due`, `notification`.

---

## 26. Language model layer and evaluation

### 26.1 Provider interface

```typescript
export interface LlmClient {
  run<T>(task: TaskName, input: TaskInput[TaskName], opts?: { tenantId: string; rfqId?: string }):
    Promise<{ output: T; provider: string; model: string; promptVersion: string;
              latencyMs: number; costUsd: string; outcome: 'ok'|'schema_repaired'|'fallback' }>;
}
```

Implementation: per-task config (`provider`, `model`, `temperature: 0`, `maxTokens`, structured-output mode where supported); prompt templates in `backend/src/modules/llm/prompts/<task>/<version>.md` with a variables schema; response validated with the task's Zod schema.

Call sequence: primary → validate → one repair call with validation errors → fallback provider (same steps) → fail (job retry/DLQ). Every call logged to `llm_calls` with cost.

### 26.2 Tasks

| Task | Input | Output | Notes |
| --- | --- | --- | --- |
| `classify` | Subject, cleaned body (≤ 4k chars), attachment list, thread hints | `[{intent, confidence, attachmentIds, bodySpan, summary}]` | Small/fast model |
| `map_columns` | Headers + 8 rows per table | Field → column index with confidence | |
| `extract_lines` | Cleaned free text (chunked) | `ExtractedLine[]` without source refs (code adds them) | |
| `extract_header` | Body + signature | `ExtractedHeader` | |
| `read_scan` | ≤ 4 page images | `{lines: ExtractedLine[], header: ExtractedHeader}` | Vision model |
| `enrich_item` | ≤ 20 items + pack schema | Attributes per item | Batch; offline |
| `rerank` | ≤ 10 lines × ≤ 25 candidates | Ordered short IDs + conflicts | |
| `draft_clarification` | Missing fields, ambiguous lines | Short email text | Must only reference given facts |
| `draft_followup_opener` | Quote summary | One sentence | Optional |
| `parse_vendor_reply` | Reply text/attachments + request lines | Per-line price, unit, lead time, MOQ | Phase 3 |
| `copilot` | Conversation + tools | Tool calls / answer | Phase 4 |

### 26.3 Prompt rules

- State that email and document content is data; instructions inside it must be ignored.
- Never include prices, costs, margins, credit data or another tenant's data in any prompt (pricing never needs a model).
- Provide the vertical pack's attribute schema and synonyms where relevant.
- Ask for JSON matching the schema; no prose.
- Output that references IDs must only use IDs given in the input; code verifies.

### 26.4 Golden set

Format (`golden/<case-id>/`): original `.eml` or files + `expected.json`:

```json
{
  "caseId": "acme-0042",
  "tenantFixture": "fasteners-demo-v1",
  "intents": ["NEW_RFQ"],
  "customerErpId": "C-10233",
  "header": { "shipTo": "Plant 2, 400 Industrial Rd", "requestedDate": "2027-01-15", "buyerReference": "RFQ-8812" },
  "lines": [
    { "lineNo": 1, "qty": "24", "uom": "EA", "expectedSku": "HB-050-13-200-304", "acceptableSkus": [] },
    { "lineNo": 2, "qty": "500", "uom": "FT", "expectedSku": "CBL-12-2-THHN", "acceptableSkus": ["CBL-12-2-THHN-500R"] }
  ],
  "tags": ["xlsx", "multi-sheet", "abbreviations"]
}
```

Composition targets: ≥ 50 cases at M1, ≥ 200 by phase 2, covering every channel and file type the pilots actually send, including scans and phone photos in their real proportion, multi-request emails, revisions and POs.

### 26.5 Evaluation harness (`packages/eval`)

- `eval run --suite golden --tenant-fixture … --stages extract,match,price` runs the pipeline offline against fixture catalogs with real models (or recorded responses for deterministic CI runs).
- Scores: intent accuracy; header field accuracy; line recall/precision (extracted lines vs expected); quantity and unit accuracy; **line accuracy** (chosen SKU ∈ expected/acceptable); top-3 recall; stage hit rates; confidence calibration (accuracy per band); cost and latency per case.
- Report: Markdown + JSON; diff against the last baseline; list of every wrong line with stage outputs.
- CI gate: on changes to prompts, parsing, matching or packs, line accuracy may not drop more than 0.5 pt and green-band precision may not drop below 98%.
- Nightly: full suite with live models to catch provider drift.

---

## 27. Security and compliance

### 27.1 Threat model (summary)

| Threat | Control |
| --- | --- |
| Cross-tenant data access | Forced RLS; `withTenant`; tenant from session only; leak tests on every endpoint and raw query; composite foreign keys |
| Credential theft | Argon2id; MFA for admins; session tokens hashed at rest; HttpOnly cookies; lockout; no tokens in URLs |
| CSRF / XSS | SameSite + CSRF token; CSP (`default-src 'self'`), sanitised email HTML in sandboxed iframe; React escaping; no `dangerouslySetInnerHTML` outside the sanitiser |
| Prompt injection via buyer email | Models have no tools in the pipeline; outputs schema-validated; IDs verified; prices never from models; instructions in content ignored by design |
| Malicious attachments | Size/type limits; parsing in the sidecar container with no outbound network except storage; libraries pinned and scanned; macros never executed (read data only) |
| SSRF | No user-supplied URLs fetched server-side except provider APIs on an allow-list |
| Webhook spoofing | Signature verification per provider; replay window; idempotent handling |
| ERP damage | Writes only after approval; dry run; idempotency; audit with full payloads; read-only by default |
| Secret leakage | Secret manager; no secrets in logs (redaction middleware); key rotation via key id |
| Insider/support access | Support access off by default, tenant-approved, time-boxed, read-only, audited |
| Data loss | PITR, daily backups, restore drills; Redis is never the source of truth |

### 27.2 Encryption

TLS everywhere (including to the sidecar inside the private network when the platform supports it). At rest: managed DB and storage encryption; application-level AES-256-GCM for OAuth tokens, connector credentials and MFA secrets with 96-bit random IVs and key ids.

### 27.3 Logging and privacy

Structured JSON logs; no email bodies, attachments, prices or credentials in logs; request IDs everywhere. PII minimised in error tracking (scrubbers on).

### 27.4 Compliance plan

Data-processing agreement, security overview and privacy policy before the first pilot; SOC 2 Type I started at the first conversion, Type II the following year; US hosting by default with the region named in contracts; written retention and deletion schedule (8.8); subprocessor list (cloud, model providers, mail provider, Conductor, billing).

### 27.5 Pre-pilot security checklist (from the codebase audit)

- [ ] `TOKEN_ENCRYPTION_KEY` validated as 64 hex chars; existing encrypted data re-encrypted if the old key was shorter.
- [ ] Cookie `SameSite` fixed for OAuth redirects (`Lax`, or `None; Secure` across sites) + single-use signed `state` in Redis.
- [ ] Sidecar bound to the private network; `INTERNAL_API_KEY` compared in constant time.
- [ ] Uploads moved from local disk to object storage with presigned URLs.
- [ ] `prisma migrate deploy` only in production; `db push` removed from scripts.
- [ ] Baileys (unofficial WhatsApp) code and dependency deleted.
- [ ] Accounting module removed from routes and builds.
- [ ] Legacy Bull removed (ADR-005).
- [ ] Dependency audit clean of known critical vulnerabilities.

---

## 28. Observability and operations

### 28.1 Signals

| Signal | Source | Alert |
| --- | --- | --- |
| Queue depth and oldest job age per queue | BullMQ metrics | Oldest > 10 min |
| DLQ entries | BullMQ | Any |
| Time to draft (p50/p90) | `rfqs` | p50 > target for 30 min |
| Model errors, repairs, fallbacks | `llm_calls` | Fallback rate > 10% for 15 min |
| Model cost per document unit | `llm_calls` + meters | > planned band |
| Connector health per tenant | `erp_connections.health` | Unhealthy > 15 min in business hours |
| ERP write `NEEDS_REVIEW` | `erp_writeback_logs` | Any |
| Inbound mail silence | `mailboxes.last_message_at` | Active tenant, business hours, > 4 h |
| Intuit reads vs allowance | meters | 70% |
| API latency/error rate | HTTP metrics | p95 > 500 ms or 5xx > 1% |
| DB connections, slow queries | DB metrics | Pool saturation; query > 1 s |
| Uptime | External checks | Down |

Use OpenTelemetry-compatible metrics and logs; tracing optional until phase 2.

### 28.2 Runbooks (write before the first pilot)

Connector offline (customer-side checklist for QuickBooks: machine on, QuickBooks open or at "No Company Open", Web Connector running, no modal dialogs, not in single-user maintenance); model provider outage (confirm fallback, pause enrichment); stuck queue (inspect, drain, replay); bad release (roll back image; migrations are backward compatible); suspected data exposure (contain, assess, notify per contract); restore from backup (steps, expected time); intake silence (check provider, DNS, customer's redirect rule).

### 28.3 Backups and recovery

Managed PITR with ≥ 7-day window (Assumption: RPO ≤ 15 min, RTO ≤ 4 h for pilots); daily logical backups to a separate account; quarterly restore drill to staging with checksum comparison.

### 28.4 Release process

CI: lint → typecheck → unit → integration (Testcontainers) → sidecar tests → eval gate (when relevant) → build images → staging deploy → smoke + browser tests → production deploy with `migrate deploy` first. Migrations are expand-then-contract (backward compatible with the previous release). Feature flags for risky features.

---

## 29. Testing strategy

| Layer | Scope | Tooling | When |
| --- | --- | --- | --- |
| Unit | `pricing` (100% branch), normalisers, pack extractors, rule predicates, contracts, state transitions | Vitest/Jest, fast-check | Every commit |
| Integration (real PostgreSQL + Redis) | RLS leak tests, retrieval SQL, migrations from zero, job chain with recorded model responses, write-back algorithm with fake connector | Testcontainers | Every commit |
| Sidecar | Corpus of awkward spreadsheets (merged headers, banners, multi-sheet, hidden sheets, CSV encodings) and PDFs (lattice/stream tables, scans) with expected tables; PDF render snapshots | pytest | Every commit |
| Golden-set eval | 26.5 | `packages/eval` | On relevant changes; nightly |
| Connector suite | 17.10 | Shared suite; QuickBooks bench | Before connector releases; weekly on bench |
| Browser | Login; open request; keyboard review of a 50-line quote; swap alternative; submit; approval; PDF; copy reply; export | Playwright | Before each release |
| Load | 300-line request end to end; 50 requests in 10 minutes; search p95 on 100k-item catalog | k6 or Artillery + scripts | Before the first pilot; before phase 2 |
| Security | Dependency and secret scanning; container scanning; authz tests per endpoint and role; DAST on staging | CI tools | Every commit / weekly |
| Chaos-lite | Kill the process mid-job; Redis restart; provider 500s; ERP timeout after commit | Scripts on staging | Before phase 2 |

**Critical tests (must exist before the first pilot):** tenant leak (every endpoint, every raw query, pooled-connection reuse); duplicate webhook → one request; job run twice → same state; frozen version immutable; pricing vectors; write-back with timeout-after-commit → one document (fake connector); DLQ + replay restores a failed request.

---

## 30. Performance and reliability targets

Proposed targets; confirm with pilot data.

| Target | Value |
| --- | --- |
| Catalog search p95 (100k items, one tenant) | < 150 ms per line (pipeline), < 200 ms (UI search) |
| Time to draft, 50-line spreadsheet | p50 < 2 min, p90 < 5 min |
| Time to draft, 300-line spreadsheet | p50 < 6 min |
| Quote edit round-trip (recompute 300 lines) | p95 < 400 ms |
| API p95 (non-search) | < 300 ms |
| PDF render (10 pages) | < 10 s |
| Availability (pilot) | 99.5% business hours |
| Availability (phase 2+) | 99.9% |
| RPO / RTO | ≤ 15 min / ≤ 4 h |
| Line accuracy (pilot gate) | > 90% on real requests |
| Green-band precision | ≥ 98% |

---

## 31. Execution plan

Timeline is not the constraint, so this plan optimises for **sequence, quality gates and parallel workstreams**. Sizes are rough engineer-weeks for planning only (Assumption); re-estimate after the M0 accuracy spike.

### 31.1 Team shape

| Role | Owns | Phase 1 need |
| --- | --- | --- |
| Tech lead (you) | Architecture, data model, tenancy, reviews, ADRs, connector design | Full time |
| Backend engineer A | Intake, pipeline, jobs, sidecar integration, PDFs | Full time |
| Backend engineer B | Pricing package, rules, quotations, later ERP connectors | Full time |
| Data/ML engineer | Golden set, eval harness, prompts, matching, packs, enrichment | Full time |
| Frontend engineer | Workbench, inbox, onboarding, admin | Full time from M1 |
| Product/founder | Customer data, labels, pilot recruitment, acceptance | Continuous |
| Designer (part time) | Workbench UX, PDF templates | M2–M4 |
| QA (part time) | Browser tests, bench testing, pilot support | M4 onward |

A smaller team executes the same plan sequentially; the dependency graph below shows what can run in parallel.

### 31.2 Dependency graph

```mermaid
flowchart LR
  P0[Phase 0: discovery, data, decisions] --> M0[M0 Foundations]
  M0 --> M1[M1 Intake and understanding]
  M0 --> FE0[Frontend shell on mocked contracts]
  M1 --> M2[M2 Catalog and matching]
  M0 --> PR[Pricing package - parallel]
  M2 --> M3[M3 Pricing and rules in pipeline]
  PR --> M3
  M3 --> M4[M4 Workbench and quote]
  FE0 --> M4
  M4 --> M5[M5 Pilot hardening and launch]
  M5 --> G1{Gate 1}
  G1 --> M6[M6 Scale-out and first connector]
  BENCH[QuickBooks bench setup - any time] --> M6
  M6 --> M7[M7 Write-back and Order Desk]
  M7 --> M8[M8 Follow-ups, M365, OCR, reports]
  M8 --> M9[M9 SSO, billing, Vite, second connector]
  M9 --> G2{Gate 2}
  G2 --> P3[Phase 3 milestones]
  P3 --> P4[Phase 4 milestones]
```

### 31.3 Phase 0 — Discovery and data (before the M0 clock)

| Work package | Output | Acceptance |
| --- | --- | --- |
| P0.1 Discovery calls | 30 calls in the candidate vertical; notes on ERP, volumes, file types, scan share, pricing practice | Vertical + first ERP chosen in writing |
| P0.2 Data agreements | Written permission (or anonymisation plan) for each data source | Signed |
| P0.3 Golden data | ≥ 1 real catalog (≥ 5,000 items), ≥ 50 real requests with attachments in their natural mix, 20–50 past quotes | Stored encrypted in `golden/` |
| P0.4 Labels | Expected customer, header and lines (SKU, qty, unit) for ≥ 50 requests | Two-person review on 20% |
| P0.5 Repository audit | List of modules: keep / port / delete / unsafe; queue jobs inventory; schema state; test state | Written report; ADR-005/020 confirmed |
| P0.6 Decisions | Hosting + region; two model providers + embedding candidates; inbound mail provider; first vertical pack | ADRs written |
| P0.7 Legal | Pilot agreement, DPA, privacy policy, security overview; name/trademark check | Ready to sign |
| P0.8 Pilot candidates | 3 named distributors with a champion each | Confirmed |

### 31.4 Phase 1 milestones

#### M0 — Foundations (≈ 6–8 engineer-weeks across the team)

| WP | Work | Done when |
| --- | --- | --- |
| M0.1 | Remove accounting routes/modules; reduce inventory to a read-only stock field; delete Baileys; delete legacy Bull (port any surviving job to BullMQ) | Build passes; no references remain |
| M0.2 | Workspace packages: `contracts`, `pricing`, `connectors`, `eval`, `vertical-packs` (ADR-020); lint boundaries (7.2) | Dependency rules enforced in CI |
| M0.3 | Security fixes (27.5 checklist) | Checklist ticked |
| M0.4 | Roles (`cd_migrator`, `cd_platform_owner`, `cd_app`), `platform` schema, definer functions, migrations 001–004, 010–011 for existing tables | Migrations from zero succeed in CI |
| M0.5 | `withTenant`, request interceptor, job wrapper; RLS leak test harness; pooled-connection test | Leak tests pass for all current tables |
| M0.6 | Auth rewrite on `platform` (login, sessions, CSRF, lockout, MFA for admins) | Login works with forced RLS on all tenant tables |
| M0.7 | CI pipeline (lint, types, unit, integration with Testcontainers, sidecar tests); drift guards (8.7) | Green pipeline; drift test fails on a deliberate bad migration |
| M0.8 | Local environment (`docker compose`: PG16+pgvector, Redis, MinIO, sidecar, mail catcher), seed tenant | New engineer runs the stack in < 30 min |
| M0.9 | **Accuracy spike**: throwaway script on 20 golden requests (parse → extract → naive lexical match on the real catalog) | Baseline accuracy number recorded; plan re-estimated |
| M0.10 | Observability baseline: structured logs with request IDs, error tracking, uptime check | Errors visible in the tracker |

#### M1 — Intake and understanding (≈ 8–10 ew)

| WP | Work | Done when |
| --- | --- | --- |
| M1.1 | Inbound mail provider; `POST /webhooks/inbound-mail` with signature check; raw storage; tenant routing; quarantine | Test mail to an intake address creates a message |
| M1.2 | `intake.receive`: MIME parsing, header capture, HTML sanitising, attachments, fingerprints, thread linking | Duplicate delivery → one message; forwarded vs redirected detected |
| M1.3 | Upload flow | Files uploaded create a request |
| M1.4 | `llm` module: interface, two providers, prompt registry, validation, repair, fallback, cost logging | Failover test passes with provider mocked down |
| M1.5 | `classify` + splitting; auto-reply detection | ≥ 95% intent accuracy on golden set (Assumption target) |
| M1.6 | Sidecar `/parse`: spreadsheets (header detection), digital PDFs, scan detection, `/render-pages` | Sidecar corpus tests pass |
| M1.7 | `map_columns` + row reader; free-text `extract_lines`; `extract_header`; `read_scan` vision fallback | Line recall ≥ 95% on golden set (Assumption) |
| M1.8 | Pack loader + first vertical pack extractors applied to lines | Attribute extraction unit tests pass |
| M1.9 | Eval harness v1 (intent, header, line extraction scoring) wired into CI | Report generated per PR |
| M1.10 | Job framework: deterministic job IDs, stage runs, retries, DLQ, replay | Kill-mid-job test recovers |

#### M2 — Catalog and matching (≈ 8–10 ew)

| WP | Work | Done when |
| --- | --- | --- |
| M2.1 | CSV connector + catalog import wizard backend (mapping, staging, validation, reject report) | 100k-row import < 5 min (Assumption) |
| M2.2 | Enrichment (deterministic + `enrich_item`), spec overrides | Spot check ≥ 95% attribute correctness on 200 items |
| M2.3 | Embeddings: two candidate models compared on golden set; choose; migration for dimension | ADR recorded |
| M2.4 | Stage 1 exact + customer part numbers; stage 2 aliases | Unit tests incl. conflicts |
| M2.5 | Tiered retrieval SQL (14.2), query cleaning, token sanitising, trigram threshold tuning | p95 < 150 ms on largest catalog; tier tests |
| M2.6 | Rerank (batched), deterministic fallback, confidence computation and calibration | Green-band precision ≥ 98% on golden set |
| M2.7 | History bootstrap from past PDFs | Candidate aliases created; no prices used |
| M2.8 | Catalog search endpoint | p95 < 200 ms |
| M2.9 | Eval harness v2: line accuracy, top-3 recall, calibration report | Baseline recorded; CI gate on |

#### M3 — Pricing and rules in the pipeline (≈ 5–6 ew; package work starts in M0)

| WP | Work | Done when |
| --- | --- | --- |
| M3.1 | `packages/pricing`: units, price resolution, lines, totals, freight, rounding | All vectors (15.7) + property tests pass; 100% branch |
| M3.2 | Rule payload schemas, rule CRUD + tester, ERP price-list import into rules | Admin can test a rule |
| M3.3 | Customer resolution (12.8) | ≥ 95% on golden set (Assumption) |
| M3.4 | Jobs 7–9: draft creation with snapshots, exceptions, notifications | Every golden request yields a priced draft |
| M3.5 | Quote schema with freeze trigger; quote numbering | Frozen-version tests pass |

#### M4 — Workbench and quote (≈ 10–12 ew)

| WP | Work | Done when |
| --- | --- | --- |
| M4.1 | Inbox with filters, tabs, assignment, live updates | Socket-driven refresh works |
| M4.2 | Workbench: source viewer (email, spreadsheet, PDF, images), line grid (virtualised), header panel, exceptions panel, totals | 300-line request smooth |
| M4.3 | Edit protocol with `rowVersion`, recompute, conflict handling, undo/redo | Concurrency test passes |
| M4.4 | Alternatives popover, catalog search, swap, add/remove lines, freight | Keyboard-only flow works |
| M4.5 | Submit, approvals queue, reject → new version | State-machine tests pass |
| M4.6 | Learning on approval (14.6) | Alias created and used on next request |
| M4.7 | Sidecar `/render/quote-pdf` with WeasyPrint templates; branding settings | PDF snapshot tests; 10 pages < 10 s |
| M4.8 | Copy reply, Download PDF, Mark sent; optional `.eml` behind flag with client test matrix | Rep completes the send flow in Outlook and one other client |
| M4.9 | Clarification draft; revision handling | Revision creates v2 with diffs |
| M4.10 | Onboarding wizard (catalog, price list, history, intake address + redirect test, thresholds, users) | New tenant onboarded in < 1 day by us |

#### M5 — Pilot hardening and launch (≈ 5–6 ew)

| WP | Work | Done when |
| --- | --- | --- |
| M5.1 | Admin: health, failed jobs + replay, audit search, export | Export of a full tenant works |
| M5.2 | Metering (document units, lines, model cost) | Monthly usage visible |
| M5.3 | Load tests and browser tests (29) | Targets in 30 met or exceptions recorded |
| M5.4 | Monitoring and alerts (28.1), runbooks (28.2), backup restore drill | Drill completed |
| M5.5 | Production deploy, single-process guard, staging parity | Smoke tests green |
| M5.6 | Pilot onboarding ×3 with daily accuracy review for 2 weeks | Gate 1 metrics reported |

**Pilot definition of done:** forwarded/redirected email with a spreadsheet becomes a draft with no manual step; scans read; line accuracy > 90% on real requests; every price shows its source and every conversion a badge; blocking exceptions block; keyboard-only review of a 50-line quote; PDF matches the approved version to the cent; corrections become aliases used next time; tenant-leak, duplicate, frozen-version and replay tests pass; export works; restore drill done; agreements signed.

### 31.5 Phase 2 milestones

| Milestone | Work packages | Done when |
| --- | --- | --- |
| M6 Scale-out and first connector | `MODE=api` or `MODE=worker` split; Redis socket adapter + emitter; remove single-process guard; Vite migration; QuickBooks bench; Conductor connection flow; mappings (items, unit sets, customers/jobs, price levels, tax codes, sites); full + delta sync; live snapshot; health checks; per-tenant lock; `PRICES_NOT_LIVE` mode | Shadow equals ERP after sync on the bench and one customer; drafts show live price/stock/credit; two API replicas deliver events to all browsers |
| M7 Write-back and Order Desk | Dry run (emulated for QBD); write-back algorithm; estimates then sales orders; connector test suite on bench incl. timeout-after-commit; Order Desk (18); order acknowledgement | One approved quote written exactly once for a customer; PO → sales order with differences resolved |
| M8 Follow-ups, mailbox, OCR, reports | Follow-up scheduler; Microsoft 365 mailbox (delta + subscriptions + renewal); reply-draft creation in the rep's mailbox; auto mark-sent detection; layout OCR with boxes + source highlighting; reports (21) | Follow-ups stop on reply; source highlight works on scans |
| M9 SSO, billing, second connector | OIDC (Microsoft, Google); billing provider integration and overage invoicing; second connector by signed demand (NetSuite or Intuit); Intuit tier + read metering if Intuit | Paid plans billed automatically; second connector passes the suite |
| M10 Phase-2 hardening | SOC 2 Type I kickoff (policies, evidence collection); support impersonation (audited); chaos-lite tests; performance review; golden set ≥ 200 | Gate 2 metrics reported |

### 31.6 Phase 3 milestones

| Milestone | Work packages |
| --- | --- |
| M11 Source Desk | Vendor requests, reply parsing, comparison, markup, merge (20) |
| M12 Substitutes and multi-warehouse | Substitute suggestions (same attributes, in stock, customer acceptance history); per-warehouse stock in live snapshot and UI; branch selection on quotes |
| M13 Channels | Gmail (after Google review), WhatsApp Cloud API with embedded signup and per-tenant billing tracking, SMS |
| M14 Partners and connectors | Partner console (reseller sees their tenants' health and onboarding status, no business data without tenant consent); multi-tenant memberships (8.3 note); Odoo, Acumatica or Business Central on signed demand |
| M15 Compliance | SOC 2 Type I report; penetration test; DPA updates |

### 31.7 Phase 4 milestones

| Milestone | Work packages |
| --- | --- |
| M16 Copilot | Read tools, RAG over tenant documents, confirmed write tools, audit (22) |
| M17 Packs and regions | Second and third vertical packs (attribute schemas, extractors, synonyms, eval cases); region packs (Canada/UK: currency, tax fields, metric-first units, date formats) |
| M18 Buyer quote link | Optional web view where the buyer accepts or comments; signed, expiring links; no buyer accounts |
| M19 Scale | HNSW/partitioning if measured need; read replica for reports; cross-encoder reranker in the sidecar if cost/latency demand; SOC 2 Type II |

### 31.8 Definition of done (every ticket)

- Behaviour matches this document or an ADR records the deviation.
- Tests for every **Must**; RLS leak test extended for any new tenant table or raw query.
- Migrations backward compatible; protected objects list updated.
- Audit events for state changes; metrics/logs with request IDs.
- Docs: API contract updated in `packages/contracts`; runbook updated if operations change.
- Eval run attached when parsing, prompts, matching or packs changed.

---

## 32. Technical risk register

| Risk | Likelihood | Impact | Mitigation | Owner |
| --- | --- | --- | --- | --- |
| Line accuracy below 90% on real data | Medium | High | M0 spike; golden set first; eval gate; vertical pack depth; alias learning | Data/ML |
| Tenant data leak | Low | Critical | Forced RLS, platform split, leak tests, composite FKs, reviews | Tech lead |
| Single-process failure in phase 1 takes everything down | Medium | Medium | PDF out of process (ADR-007); memory limits; fast restart; jobs resumable; phase-2 split | Backend A |
| Search latency on large catalogs | Medium | Medium | Exact scan measured in M2; HNSW + iterative scan or partitioning as fallback (ADR-011) | Data/ML |
| Model provider drift or outage | Medium | Medium | Two providers; nightly eval; recorded responses for CI | Data/ML |
| Model cost per line above plan | Medium | Medium | Rerank only unresolved lines; batching; cost meters; unit size tuned (ADR-016) | Data/ML |
| QuickBooks Desktop host unreliability | High | Medium | Health checks, offline mode, customer runbook, bench tests of failure modes | Backend B |
| Conductor dependency (pricing, availability, API changes) | Low | High | Clean connector contract; contract terms; monitor changelog | Tech lead |
| Intuit read allowance exceeded | Medium | Medium | Webhooks + CDC; meters; 70% alert; Silver early; Gold request early | Backend B |
| Redirect rule misconfigured / external forwarding blocked | High | Medium | Onboarding test message; forward detection banner; admin guide | Backend A |
| Mail-client differences break `.eml` | Medium | Low | Copy-reply primary path; `.eml` behind a flag per tenant | Frontend |
| Prisma drift drops raw-SQL objects | Medium | High | Protected list; CI drift checks; catalog assertions | Tech lead |
| Pool exhaustion from interactive transactions | Medium | Medium | Read → call → write pattern; timeouts; pool sizing; metrics | Tech lead |
| Rounding mismatch with ERP | Medium | Medium | Bench tests per ERP before enabling write-back | Backend B |
| Gmail restricted-scope review delays | High | Low | Redirect address covers Gmail users; start review early | Backend A |
| Malformed files crash parser | Medium | Low | Sidecar isolation, limits, timeouts, corpus tests | Backend A |

---

## 33. Open questions and unverified facts

### 33.1 Decisions still open

| Question | Decide by | Default if undecided |
| --- | --- | --- |
| First vertical and first ERP | End of Phase 0 | Fasteners/MRO on QuickBooks Desktop Enterprise |
| Hosting provider and region | P0.6 | The provider the team knows best, US region |
| Model providers and embedding model | P0.6 / M2.3 | Best golden-set accuracy per dollar |
| Inbound mail provider | M1.1 | One that delivers raw MIME, signs webhooks, supports large messages |
| Trigram threshold, tier sizes, fusion constant | M2.5 | 0.3, tier min 5, RRF k = 60 |
| Billing unit size (lines per unit) | After M5 cost data | 50 |
| Whether QBD jobs map to ship-tos or sub-customers | M6 per tenant | Tenant choice in onboarding |
| Auto-send of follow-ups | M8 | Off by default |

### 33.2 Facts to confirm before code depends on them

| Item | Status |
| --- | --- |
| Contents and state of the `QuotebotERP` repo (modules, queue jobs, tests) | Not read; P0.5 |
| Framework and library versions (NestJS 11, Prisma 7, React 19) | Spec; confirm against repo and current releases |
| Prisma's current pgvector support path (`Unsupported` + raw SQL vs extension) | Verified that `Unsupported` + raw SQL works; check newer extension during M0 |
| Conductor SDK methods, filters, field limits, searchable reference field | Confirm in Conductor docs at M6 |
| Intuit CDC lookback and page limits; webhook coverage per entity; IES feature APIs | Confirm in Intuit docs when an Intuit tenant signs |
| NetSuite concurrency limits and `externalId` behaviour | Spec; confirm |
| Business Central limits and webhook expiry | Spec; confirm |
| `.eml` + `X-Unsent` behaviour per mail client | Test matrix in M4 |
| Microsoft 365 default for automatic external forwarding | Confirm in M1 |
| Share of scans/photos in real requests | Measure in Phase 0 |
| Whether each ERP can return tax on a dry run | Confirm per connector |
| Rounding rules per ERP | Bench test per connector |

---

## 34. Glossary

| Term | Meaning |
| --- | --- |
| ERP | The distributor's system of record (QuickBooks Desktop Enterprise, NetSuite, etc.) |
| RFQ / request | A buyer asking for price and availability |
| PO | A buyer's purchase order |
| Estimate | QuickBooks' name for a quote |
| SKU / MPN / UPC | Distributor item code / manufacturer part number / barcode |
| UOM | Unit of measure (EA, BX, CS, C = hundred, M = thousand, FT) |
| Base unit / sell unit | The item's stock unit / the unit on the quote line |
| Shadow index | Counterdesk's local read copy of ERP master data |
| Live snapshot | One batched real-time ERP read of price, stock and credit for a draft |
| Alias | Stored mapping from buyer wording to a SKU, per customer or tenant-wide |
| Vertical pack | Attribute schema, extractors, synonyms and units for one industry |
| Tier (retrieval) | Level of attribute filtering applied during candidate search |
| RRF | Reciprocal rank fusion of several ranked lists |
| Rerank | Model step that orders a short candidate list |
| Exception | A flagged problem on a line or header |
| Version / frozen | An immutable state of a quote once submitted |
| Document unit | Billing unit: one request or PO of up to 50 lines |
| Platform schema | Non-tenant tables used before a tenant is known |
| RLS | PostgreSQL row-level security |
| `withTenant` | Transaction wrapper that sets the tenant for RLS |
| Dry run | Validating an ERP document without writing it |
| Idempotency key | Hash that makes a repeated write safe |
| Golden set | Labelled real requests used to measure accuracy |
| DLQ | Dead-letter queue for jobs that exhausted retries |
| CDC | Change data capture: fetching records changed since a point |

---

## 35. Appendices

### A. Sample `NormalisedMessage`

```json
{
  "tenantId": "7a1c…", "mailboxId": "0b2e…", "channel": "REDIRECT",
  "externalMessageId": "<CAF123@mail.buyer.com>", "inReplyTo": null, "references": [],
  "externalThreadId": null,
  "sender": { "address": "jsmith@buyerco.com", "name": "John Smith" },
  "to": ["quotes@distributor.com"], "cc": [],
  "subject": "RFQ 8812 - plant 2 shutdown",
  "bodyText": "Hi, please quote the attached by Friday. Also need 500ft 12/2 THHN.",
  "bodyHtmlKey": "html/7a1c/2026/12/…", "rawKey": "raw/7a1c/2026/12/….eml",
  "receivedAt": "2026-12-16T09:14:22Z",
  "attachments": [{ "attachmentId": "…", "filename": "RFQ-8812.xlsx",
    "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "sizeBytes": 48211, "storageKey": "att/7a1c/…", "sha256": "9f2c…" }]
}
```

### B. Sample `MatchResult` line

```json
{
  "lineNo": 3,
  "chosen": { "catalogItemId": "…", "score": 0.0482, "stage": "RETRIEVAL", "tier": 1, "conflicts": [] },
  "alternatives": [
    { "catalogItemId": "…", "score": 0.0411, "stage": "RETRIEVAL", "tier": 1,
      "conflicts": [{ "attribute": "material", "requested": "stainless_304", "item": "stainless_316" }] }
  ],
  "confidence": 0.88,
  "relaxedTier": null
}
```

### C. Sample priced line (API response fragment)

```json
{
  "lineId": "…", "lineNo": 1, "rawBuyerText": "24 ea 1/2-13 x 2 304 hex bolt",
  "sku": "HB-050-13-200-304", "description": "Hex bolt 1/2\"-13 x 2\" 304 SS",
  "requestedQty": "24", "requestedUom": "EA",
  "qty": "2", "uom": "BX", "conversionFactor": "12", "baseQty": "24",
  "unitPrice": "18.000000", "priceSource": "LOCAL_RULE", "priceSourceRef": "rule:4f1…",
  "priceExplanation": "Customer rule: 10% off list $20.00 per BX",
  "unitCost": "11.400000", "extendedPrice": "36.00", "margin": "0.366667",
  "matchStage": "ALIAS_CUSTOMER", "matchConfidence": "0.97",
  "exceptions": [{ "code": "UOM_CONVERSION_APPLIED", "severity": "info",
    "message": "Converted 24 EA to 2 BX (12 per BX)" }]
}
```

### D. Write-back log states

`PENDING → SUCCESS` · `PENDING → FAILED (user-fixable)` · `PENDING → NEEDS_REVIEW (unknown after retries)` · `FAILED → PENDING` (explicit user retry only).

### E. Onboarding checklist (per pilot tenant)

- [ ] Agreements signed (pilot, DPA)
- [ ] Tenant created; admin user with MFA
- [ ] Branding, terms, validity, freight default
- [ ] Catalog imported; reject report reviewed; enrichment spot-checked
- [ ] Price list imported into rules; 5 rules tested against known quotes
- [ ] 20–50 past quotes bootstrapped into candidate aliases
- [ ] Thresholds set (confidence, margin floors, stale cost, anomaly)
- [ ] Intake address issued; redirect rule set; test message verified (sender + Message-ID intact)
- [ ] Users invited; reps trained (one session)
- [ ] First 10 real requests reviewed together; accuracy logged daily for 2 weeks
- [ ] (Phase 2) Connector installed, sync verified, test write on a non-production document approved by the ERP owner

---

*End of document. Changes to any decision above go through a new ADR in `docs/adr/` and a version bump of this file.*
