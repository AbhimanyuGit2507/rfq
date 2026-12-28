import { Prisma } from '@prisma/client';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ErpConnectorError, unitSize } from '@cd/connectors';
import { ERP_DOCUMENT_KINDS, type ErpDocument, type ErpDocumentAnswer, type ErpDocumentKind, type ErpDocumentQuery } from '@cd/contracts';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { type ActiveConnection, ErpService, isErpBusy } from './erp.service.js';
import { dueMonths, firstDay, type MonthsRead, readBackTo, slicesOf } from './reading-plan.js';

const MINUTE = 60_000;
/** The rest is read at the next check, so that one long history does not hold up everybody else's updates. */
const BUDGET = 5 * MINUTE;
const CHANGES_EVERY = 55 * MINUTE;
const OVERLAP = 10 * MINUTE;
const UNAVAILABLE_AGAIN = 24 * 60 * MINUTE;
const OPEN_AT_ONCE = 500;
/** An ERP that does one thing at a time is asked for about a week at a time. */
const PARTS_OF_A_MONTH = 4;

interface KindState {
  /** From when on changes have to be read. */
  since?: string;
  changedAt?: string;
  months: MonthsRead;
  /** Why this ERP, or this user of it, does not show them. */
  unavailable?: string;
  triedAt?: string;
}
type State = Partial<Record<ErpDocumentKind, KindState>>;

export interface Coverage {
  on: boolean;
  /** What is connected. Null without an ERP the app can read these records from. */
  provider: string | null;
  kinds: Array<{ kind: ErpDocumentKind; count: number; readBackTo: string | null; isComplete: boolean; unavailable: string | null }>;
  readAt: string | null;
  /** Names this reading. Turning it off, or connecting another ERP, ends it. */
  readingId: string | null;
}

/** The copy was turned off, and maybe on again, while something was still working on it. */
class ReadingEnded extends Error {}

/** Holds a reading open until the end of the transaction. False when it has ended. */
export async function isStillReading(tx: TenantTx, readingId: string): Promise<boolean> {
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM public.sync_cursors WHERE id = ${readingId}::uuid FOR KEY SHARE`).length > 0;
}

/**
 * Keeps a copy of two years of invoices, bills and orders (ADR-039). Changes are read every hour. A payment does not
 * always count as a change, and a deletion never does, so open documents and whole months are read again as well.
 */
@Injectable()
export class ErpDocumentsService {
  constructor(
    private readonly erp: ErpService,
    private readonly tenancy: TenancyService,
  ) {}

  private async load(tx: TenantTx, conn: ActiveConnection) {
    const row = await tx.syncCursor.findFirst({ where: { connection_id: conn.id, entity: 'documents' } });
    return { id: row?.id ?? null, state: (row?.cursor ? JSON.parse(row.cursor) : {}) as State, at: row?.last_success_at ?? null };
  }

  /** Two can be reading at once: the hourly one, and the one that starts when somebody turns it on. Neither forgets what the other has read. */
  private async save(tenantId: string, readingId: string, state: State): Promise<void> {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ cursor: string | null }>>`SELECT cursor FROM public.sync_cursors WHERE id = ${readingId}::uuid FOR UPDATE`;
      if (!row) throw new ReadingEnded();
      const saved = (row.cursor ? JSON.parse(row.cursor) : {}) as State;
      const oldest = firstDay(new Date()).slice(0, 7);
      for (const kind of ERP_DOCUMENT_KINDS) {
        const months = saved[kind]?.months ?? {};
        if (!state[kind]) {
          if (saved[kind]) state[kind] = saved[kind];
          continue;
        }
        for (const [month, at] of Object.entries(months)) if (month >= oldest && at > (state[kind].months[month] ?? '')) state[kind].months[month] = at;
      }
      await tx.syncCursor.update({ where: { id: readingId }, data: { cursor: JSON.stringify(state), last_success_at: new Date() } });
    });
  }

  /** The reading that goes on, or a new one. Null when the copy is turned off. */
  private async open(tenantId: string, conn: ActiveConnection): Promise<{ id: string; state: State } | null> {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      // Waits for whoever is turning it on or off right now.
      const [settings] = await tx.$queryRaw<Array<{ erp_records: boolean }>>`SELECT erp_records FROM public.tenant_settings FOR SHARE`;
      if (!settings?.erp_records) return null;
      const key = { tenant_id: tenantId, connection_id: conn.id, entity: 'documents' };
      // Turning it on and the hourly check can both get here first.
      await tx.syncCursor.createMany({ data: [key], skipDuplicates: true });
      const { id, state } = await this.load(tx, conn);
      return { id: id!, state };
    });
  }

  async coverage(tenantId: string, now = new Date()): Promise<Coverage> {
    const conn = await this.erp.getActiveConnection(tenantId);
    const provider = conn && this.erp.canReadDocuments(conn.provider, tenantId) ? conn.provider : null;
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const settings = await tx.tenantSettings.findFirst({ select: { erp_records: true } });
      const { id, state, at } = provider ? await this.load(tx, conn!) : { id: null, state: {} as State, at: null };
      const counts = await tx.erpDocument.groupBy({ by: ['kind'], _count: true });
      return {
        on: Boolean(settings?.erp_records),
        provider,
        kinds: ERP_DOCUMENT_KINDS.map((kind) => {
          const back = readBackTo(state[kind]?.months ?? {}, now);
          return {
            kind,
            count: counts.find((c) => c.kind === kind)?._count ?? 0,
            readBackTo: back,
            isComplete: back !== null && back <= firstDay(now),
            unavailable: state[kind]?.unavailable ?? null,
          };
        }),
        readAt: at?.toISOString() ?? null,
        readingId: id,
      };
    });
  }

  /** Reads what is due. Gives back whether anything was read, so that the checks run only when there is news. */
  async refresh(tenantId: string, opts: { budgetMs?: number; now?: Date } = {}): Promise<boolean> {
    const now = opts.now ?? new Date();
    const conn = await this.erp.getActiveConnection(tenantId);
    if (!conn || !this.erp.canReadDocuments(conn.provider, tenantId)) return false;
    const reading = await this.open(tenantId, conn);
    if (!reading) return false;
    const { state } = reading;

    const readable = ERP_DOCUMENT_KINDS.filter((k) => !state[k]?.unavailable || now.getTime() - Date.parse(state[k]!.triedAt ?? '') > UNAVAILABLE_AGAIN);
    const isDue = readable.some((k) => dueMonths(state[k]?.months ?? {}, now).length > 0 || now.getTime() - Date.parse(state[k]?.changedAt ?? '1970-01-01') > CHANGES_EVERY);
    if (!isDue) return false;

    const run = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.syncRun.create({
        data: { tenant_id: tenantId, connection_id: conn.id, entity: 'documents', mode: Object.keys(state).length > 0 ? 'delta' : 'full', status: 'running' },
      }),
    );
    const finish = (data: object) => this.tenancy.withTenant(tenantId, (tx) => tx.syncRun.update({ where: { id: run.id }, data: { finished_at: new Date(), ...data } }));
    const seen = { n: 0 };
    try {
      await this.readAll(tenantId, conn, reading, readable, now, Date.now() + (opts.budgetMs ?? BUDGET), seen);
      await finish({ status: 'success', counts: { upserted: seen.n } });
    } catch (err) {
      if (err instanceof ReadingEnded) {
        await finish({ status: 'success', counts: { upserted: seen.n } });
        return false;
      }
      if (isErpBusy(err)) {
        // Someone is quoting. What was read so far is kept, and the next check goes on from there.
        await finish({ status: 'success', counts: { upserted: seen.n } });
        return seen.n > 0;
      }
      await finish({ status: 'failed', counts: { upserted: seen.n }, errors: [{ message: err instanceof Error ? err.message : String(err) }] });
      throw err;
    }
    return true;
  }

  private async readAll(tenantId: string, conn: ActiveConnection, { id, state }: { id: string; state: State }, kinds: ErpDocumentKind[], now: Date, until: number, seen: { n: number }): Promise<void> {
    const parts = this.erp.answersAtOnce(conn.provider, tenantId) === 1 ? PARTS_OF_A_MONTH : 1;
    const ask = this.erp.documentReader(tenantId, conn);
    const stop = new Set<ErpDocumentKind>();
    /** Reads one thing. A kind the ERP does not show is noted and left out from then on. */
    const read = async (kind: ErpDocumentKind, query: ErpDocumentQuery): Promise<ErpDocumentAnswer | null> => {
      try {
        const answer = await ask(query);
        seen.n += answer.documents.length;
        delete state[kind]!.unavailable;
        return answer;
      } catch (err) {
        if (!(err instanceof ErpConnectorError) || err.errorClass !== 'USER_FIXABLE') throw err;
        logJson('warn', 'The ERP does not show a kind of document', { tenantId, kind, code: err.code });
        state[kind]!.unavailable = err.message;
        state[kind]!.triedAt = now.toISOString();
        stop.add(kind);
        return null;
      }
    };

    for (const kind of kinds) {
      const s = (state[kind] ??= { months: {} });
      const from = new Date(Date.now() - OVERLAP).toISOString().replace(/\.\d{3}Z$/, '+00:00');
      const isDue = now.getTime() - Date.parse(s.changedAt ?? '1970-01-01') > CHANGES_EVERY;
      if (s.since && isDue) {
        const changed = await read(kind, { kind, changedSince: s.since });
        if (changed) {
          await this.store(tenantId, id, kind, changed, now);
          await this.readOpenAgain(tenantId, id, kind, read, now);
        }
      }
      // Only what was read moves the mark. While months are read for the first time, changes wait for their turn.
      if (!stop.has(kind) && (!s.since || isDue)) Object.assign(s, { since: from, changedAt: now.toISOString() });
      await this.save(tenantId, id, state);
    }

    // Newest first for every kind, so that the checks on recent months can start while the rest is still being read.
    const months = [...new Set(kinds.flatMap((k) => dueMonths(state[k]!.months, now)))].sort().reverse();
    for (const month of months) {
      for (const kind of kinds) {
        const s = state[kind]!;
        if (stop.has(kind) || !dueMonths(s.months, now).includes(month)) continue;
        if (Date.now() > until) return;
        const whole: ErpDocumentAnswer = { documents: [], removed: [] };
        for (const slice of slicesOf(month, parts)) {
          const part = await read(kind, { kind, ...slice });
          if (!part) break;
          whole.documents.push(...part.documents);
          whole.removed.push(...part.removed);
        }
        if (!stop.has(kind)) {
          await this.store(tenantId, id, kind, whole, now, month);
          s.months[month] = new Date().toISOString();
        }
        await this.save(tenantId, id, state);
      }
    }
    const oldest = firstDay(now).slice(0, 7);
    for (const kind of kinds) for (const m of Object.keys(state[kind]!.months)) if (m < oldest) delete state[kind]!.months[m];
    await this.tenancy.withTenant(tenantId, (tx) => tx.erpDocument.deleteMany({ where: { doc_date: { lt: new Date(firstDay(now)) } } }));
    await this.save(tenantId, id, state);
  }

  /** Those waiting for money, goods or an invoice, the ones not looked at for longest first. */
  private async readOpenAgain(
    tenantId: string,
    readingId: string,
    kind: ErpDocumentKind,
    read: (kind: ErpDocumentKind, query: ErpDocumentQuery) => Promise<ErpDocumentAnswer | null>,
    now: Date,
  ): Promise<void> {
    const open = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.erpDocument.findMany({ where: { kind, is_open: true, read_at: { lt: now } }, orderBy: { read_at: 'asc' }, take: OPEN_AT_ONCE, select: { erp_document_id: true } }),
    );
    for (let i = 0; i < open.length; i += 50) {
      const answer = await read(kind, { kind, ids: open.slice(i, i + 50).map((d) => d.erp_document_id) });
      if (!answer) return;
      await this.store(tenantId, readingId, kind, answer, now);
    }
  }

  /** With `month`, the answer is all there is of it, and whatever else we have of it is gone from the ERP. */
  private async store(tenantId: string, readingId: string, kind: ErpDocumentKind, answer: ErpDocumentAnswer, now: Date, month?: string): Promise<void> {
    const from = firstDay(now);
    // A list that moves while it is being read can name a document twice.
    const documents = [...new Map(answer.documents.map((d) => [d.erpDocumentId, d])).values()].filter((d) => d.date >= from);
    await this.tenancy.withTenant(
      tenantId,
      async (tx) => {
        if (!(await isStillReading(tx, readingId))) throw new ReadingEnded();
        if (month) {
          const kept = documents.map((d) => d.erpDocumentId);
          const [first, last] = [slicesOf(month, 1)[0]!.from, slicesOf(month, 1)[0]!.to];
          await tx.$executeRaw`
            DELETE FROM public.erp_documents
            WHERE kind = ${kind} AND doc_date BETWEEN ${first}::date AND ${last}::date AND erp_document_id <> ALL(${kept}::text[])`;
        }
        if (answer.removed.length > 0) await tx.erpDocument.deleteMany({ where: { kind, erp_document_id: { in: answer.removed } } });
        await this.fillUnits(tx, documents);
        await this.fillCustomers(tx, documents);
        for (let i = 0; i < documents.length; i += 500) await upsert(tx, tenantId, documents.slice(i, i + 500));
      },
      { timeoutMs: 120_000 },
    );
  }

  /** QuickBooks names a line's unit and does not say how much it holds. The item in the catalog does. */
  private async fillUnits(tx: TenantTx, documents: ErpDocument[]): Promise<void> {
    const lines = documents.flatMap((d) => d.lines).filter((l) => l.unitSize === undefined && l.erpItemId);
    const ids = [...new Set(lines.map((l) => l.erpItemId!))];
    if (ids.length === 0) return;
    const items = await tx.$queryRaw<Array<{ erp_item_id: string; units: Array<{ uom: string; factor: string }> }>>`
      SELECT erp_item_id, uom_conversions AS units FROM public.catalog_items WHERE erp_item_id = ANY(${ids}::text[])`;
    const units = new Map(items.map((i) => [i.erp_item_id, i.units]));
    for (const l of lines) l.unitSize = unitSize(units.get(l.erpItemId!) ?? [], l.uom);
  }

  /** Work on a job is work for the customer it is done for: one balance, and one habit of buying. */
  private async fillCustomers(tx: TenantTx, documents: ErpDocument[]): Promise<void> {
    const names = [...new Set(documents.flatMap((d) => d.jobOf ?? []))];
    if (names.length === 0) return;
    const customers = await tx.customer.findMany({ where: { name: { in: names } }, select: { name: true, erp_customer_id: true } });
    const idOf = new Map(customers.map((c) => [c.name, c.erp_customer_id]));
    for (const d of documents) if (d.jobOf && idOf.has(d.jobOf)) Object.assign(d, { partyId: idOf.get(d.jobOf), partyName: d.jobOf });
  }

  /** Turning it off removes the copy and everything found in it. */
  async turn(tenantId: string, on: boolean, note: (tx: TenantTx) => Promise<unknown>): Promise<void> {
    if (on) {
      const conn = await this.erp.getActiveConnection(tenantId);
      if (!conn || !this.erp.canReadDocuments(conn.provider, tenantId)) {
        throw new AppError('VALIDATION_FAILED', 'Connect QuickBooks Desktop or Odoo first', HttpStatus.BAD_REQUEST);
      }
    }
    await this.tenancy.withTenant(
      tenantId,
      async (tx) => {
        await tx.tenantSettings.updateMany({ data: { erp_records: on } });
        if (!on) {
          // First, because it waits for whatever is being stored right now and stops what comes after.
          await tx.syncCursor.deleteMany({ where: { entity: 'documents' } });
          await tx.erpDocument.deleteMany();
          await tx.moneyFinding.deleteMany();
          // It holds monthly totals of what was just deleted.
          await tx.erpConnection.updateMany({ data: { check_report: Prisma.DbNull } });
        }
        await note(tx);
      },
      { timeoutMs: 120_000 },
    );
    if (on) await this.erp.syncSoon(tenantId);
  }
}

async function upsert(tx: TenantTx, tenantId: string, documents: ErpDocument[]): Promise<void> {
  const heads = documents.map(({ lines: _, ...d }) => d);
  const saved = await tx.$queryRaw<Array<{ id: string; erp_document_id: string }>>`
    INSERT INTO public.erp_documents AS d
      (tenant_id, kind, erp_document_id, party_id, party_name, number, their_number, doc_date, due_date, expected_date, total, open_amount, is_open, foreign_currency, links)
    SELECT ${tenantId}::uuid, x.kind, x."erpDocumentId", x."partyId", x."partyName", x.number, x."theirNumber", x.date, x."dueDate", x."expectedDate", x.total, x."openAmount",
           x."isOpen", x."foreignCurrency", ARRAY(SELECT jsonb_array_elements_text(x.links))
    FROM jsonb_to_recordset(${JSON.stringify(heads)}::jsonb) AS x(
      kind text, "erpDocumentId" text, "partyId" text, "partyName" text, number text, "theirNumber" text, date date, "dueDate" date, "expectedDate" date,
      total numeric, "openAmount" numeric, "isOpen" boolean, "foreignCurrency" text, links jsonb)
    ON CONFLICT (tenant_id, kind, erp_document_id) DO UPDATE SET
      party_id = excluded.party_id, party_name = excluded.party_name, number = excluded.number, their_number = excluded.their_number, doc_date = excluded.doc_date,
      due_date = excluded.due_date, expected_date = excluded.expected_date, total = excluded.total, open_amount = excluded.open_amount, is_open = excluded.is_open,
      foreign_currency = excluded.foreign_currency, links = excluded.links, read_at = now()
    RETURNING d.id, d.erp_document_id`;
  const idOf = new Map(saved.map((s) => [s.erp_document_id, s.id]));
  const lines = documents.flatMap((d) => d.lines.map((l, i) => ({ ...l, documentId: idOf.get(d.erpDocumentId), lineNo: i + 1 })));
  await tx.$executeRaw`DELETE FROM public.erp_document_lines WHERE document_id = ANY(${saved.map((s) => s.id)}::uuid[])`;
  await tx.$executeRaw`
    INSERT INTO public.erp_document_lines
      (tenant_id, document_id, line_no, erp_item_id, description, qty, uom, unit_size, unit_price, amount, qty_received, qty_billed, qty_delivered)
    SELECT ${tenantId}::uuid, x."documentId", x."lineNo", x."erpItemId", x.description, x.qty, x.uom, x."unitSize", x."unitPrice", x.amount, x."qtyReceived", x."qtyBilled", x."qtyDelivered"
    FROM jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS x(
      "documentId" uuid, "lineNo" int, "erpItemId" text, description text, qty numeric, uom text, "unitSize" numeric, "unitPrice" numeric, amount numeric,
      "qtyReceived" numeric, "qtyBilled" numeric, "qtyDelivered" numeric)`;
}
