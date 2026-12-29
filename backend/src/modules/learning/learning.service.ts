import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { type MatchResult, PAST_QUOTES } from '@cd/contracts';
import { DEFAULT_PACK, loadDefaultPack } from '@cd/vertical-packs';
import { type LearningState, Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { chunks } from '../../common/chunks.js';
import { AppError } from '../../common/errors.js';
import { csvCell } from '../admin/exports.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ListsService } from '../lists/lists.service.js';
import { aliasKey, wordsOf } from '../matching/match-inputs.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { atLeast, type Example, type Guess, isTooOftenWrong, LATELY, Learner, MOST_EXAMPLES, type Proof, prove, TARGET } from './learner.js';
import { forgetTermsFromQuotes } from '../knowledge/forget.js';

/** Longer texts are left alone: a size that stands after this must not be overlooked, and few are written twice. */
const LONGEST = 300;
export const PROVE = 'learning.prove';
type Actor = { tenantId: string; userId: string };
/** Lines of all companies together that one process keeps ready. */
const KEPT_LINES = 90_000;
/** After this, lines that came in since are read in, however few they are. */
const FRESH_FOR = 15 * 60_000;
/** A test that has not ended by then waits for the next night. */
const TEST_TAKES = 10 * 60_000;
/** A quote is dated in one place and approved in the other, in different time zones. */
const TWO_DAYS = 2 * 86_400_000;
const SHOWN = 100;
const SHOWN_PROBLEMS = 200;

/** Lets other requests be answered after every few milliseconds of work on a long list. */
function inTurns(): () => Promise<void> {
  let since = Date.now();
  return async () => {
    if (Date.now() - since < 8) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = Date.now();
  };
}

interface Kept {
  learner: Learner;
  lines: number;
  /** All there were when it was read, and when that was, by the clock of the database. */
  total: number;
  upTo: Date;
  readAt: number;
}

/** What the learner may do for one workspace now. */
export interface InUse {
  /** Fills in lines it is sure of. */
  fills: boolean;
  proof: Proof | null;
  guess(wording: string, customerId: string | null): Guess | null;
}

/** A cross-reference that somebody switched off, for all customers or for the one of the line. */
const switchedOff = (whose: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM public.sku_aliases a
  WHERE a.tenant_id = e.tenant_id AND a.raw_text_norm = e.wording AND a.catalog_item_id = e.catalog_item_id AND a.status = 'retired' AND ${whose})`;
const REFUSED = Prisma.sql`(${switchedOff(Prisma.sql`a.customer_id = e.customer_id`)} OR ${switchedOff(Prisma.sql`a.customer_id IS NULL`)})`;
/** Not used are lines of customers whose memory is switched off, and those behind a cross-reference that was switched off. */
const USED = Prisma.sql`
  public.learning_examples e LEFT JOIN public.customers c ON c.tenant_id = e.tenant_id AND c.id = e.customer_id
  WHERE coalesce(c.memory_on, true) AND NOT ${REFUSED}`;

const isPassed = (proof: Proof | null) => proof !== null && (proof.repeats.threshold !== null || proof.fresh.threshold !== null);
const share = (n: number, of: number) => (of ? n / of : 0);
/** Right answers in a row that prove it. */
const NEEDED = Array.from({ length: 1_000 }, (_, i) => i + 1).find((n) => atLeast(n, n) >= TARGET)!;

/** Learns from the company's own quotes which item its buyers mean, and shows what it learned (ADR-048). */
@Injectable()
export class LearningService {
  private readonly kept = new Map<string, Kept>();
  private readonly reading = new Map<string, Promise<Kept>>();

  constructor(
    private readonly tenancy: TenancyService,
    private readonly lists: ListsService,
    private readonly audit: AuditService,
    @InjectQueue(QUEUES.MAINTENANCE) private readonly queue: Queue,
  ) {}

  /** The learner of a workspace, or null where there is nothing to use. */
  async inUse(tenantId: string): Promise<InUse | null> {
    const state = await this.tenancy.withTenant(tenantId, (tx) => tx.learningState.findUnique({ where: { tenant_id: tenantId } }));
    if (state?.is_on === false) return null;
    const { learner, lines } = await this.learnerOf(tenantId);
    if (lines === 0) return null;
    return { fills: Boolean(state?.may_fill && !state.paused_at), proof: (state?.proof ?? null) as Proof | null, guess: (wording, customerId) => (wording.length > LONGEST ? null : learner.guess(wording, customerId)) };
  }

  /** Keeps what it read, and reads again when something was deleted or enough was added. */
  private async learnerOf(tenantId: string): Promise<Kept> {
    const kept = this.kept.get(tenantId);
    if (kept) {
      const [now] = await this.tenancy.withTenant(
        tenantId,
        (tx) => tx.$queryRaw<Array<{ then: number; total: number }>>`
          SELECT count(*) FILTER (WHERE e.created_at <= ${kept.upTo})::int AS "then", count(*)::int AS total FROM ${USED}
        `,
      );
      const added = now!.total - now!.then;
      const isStale = added > kept.total / 100 || (added > 0 && Date.now() - kept.readAt > FRESH_FOR);
      if (now!.then === kept.total && !isStale) {
        // Used last, so it is the last to go.
        this.kept.delete(tenantId);
        this.kept.set(tenantId, kept);
        return kept;
      }
    }
    // Several requests at once wait for the same reading.
    const running = this.reading.get(tenantId);
    if (running) return running;
    const work = this.read(tenantId).then(({ examples: _, ...fresh }) => {
      this.kept.delete(tenantId);
      this.kept.set(tenantId, fresh);
      let lines = [...this.kept.values()].reduce((n, k) => n + k.lines, 0);
      for (const [id, k] of this.kept) {
        if (lines <= KEPT_LINES || id === tenantId) break;
        this.kept.delete(id);
        lines -= k.lines;
      }
      return fresh;
    });
    this.reading.set(tenantId, work);
    try {
      return await work;
    } finally {
      this.reading.delete(tenantId);
    }
  }

  private async read(tenantId: string): Promise<Kept & { examples: Example[] }> {
    const { rows, total, upTo } = await this.tenancy.withTenant(
      tenantId,
      async (tx) => {
        const [all] = await tx.$queryRaw<Array<{ total: number; at: Date }>>`SELECT count(*)::int AS total, now() AS at FROM ${USED} AND e.created_at <= now()`;
        const rows = await tx.$queryRaw<Array<{ wording: string; item: string; customer: string | null; named: string | null; at: Date; quote: string; by_itself: boolean }>>`
          SELECT e.wording, e.catalog_item_id AS item, e.customer_id AS customer, e.customer_named AS named, e.happened_at AS at, e.quote_ref AS quote, e.by_itself
          FROM ${USED} AND e.created_at <= ${all!.at}
          ORDER BY e.happened_at DESC, e.id LIMIT ${MOST_EXAMPLES}
        `;
        return { rows, total: all!.total, upTo: all!.at };
      },
      { timeoutMs: 60_000 },
    );
    const examples = rows.reverse().map((r): Example => ({ text: r.wording, itemId: r.item, customerId: r.customer, named: r.named, at: r.at.getTime(), quote: r.quote, counts: !r.by_itself }));
    return { learner: await Learner.from(examples, inTurns()), examples, lines: examples.length, total, upTo, readAt: Date.now() };
  }

  /** Tests the learner on the company's own lines and keeps the result. Until it passes, it fills in nothing. */
  async prove(tenantId: string): Promise<void> {
    const startedAt = new Date();
    const before = await this.tenancy.withTenant(tenantId, (tx) => tx.learningState.findUnique({ where: { tenant_id: tenantId } }));
    const { learner, examples } = await this.read(tenantId);
    if (examples.length === 0 && !before) return;
    const proof = examples.length ? await prove(learner, examples, inTurns()) : null;
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const state = await this.stateOf(tx, tenantId);
      // Lines were loaded or deleted meanwhile, and another test was asked for. This one is about what is no longer there.
      if (state.test_asked_at?.getTime() !== before?.test_asked_at?.getTime()) return;
      if (state.proved_at && state.proved_at > startedAt) return;
      const passed = isPassed(proof);
      const stops = state.may_fill && !state.paused_at && !passed;
      await tx.learningState.update({
        where: { tenant_id: tenantId },
        data: { proof: proof ? (proof as object) : Prisma.DbNull, proved_at: startedAt, ...(stops ? { paused_at: new Date() } : {}) },
      });
      if (stops) await this.sayPaused(tx, tenantId, { test: 'not passed' });
      else if (passed && state.is_on && !state.may_fill) await this.tell(tx, tenantId, 'learning.ready', 'ready');
    });
  }

  /** Those who can act on it, once for each `once`. */
  private async tell(tx: TenantTx, tenantId: string, kind: string, once: string): Promise<void> {
    if (await tx.notification.count({ where: { kind, payload: { path: ['once'], equals: once } } })) return;
    const people = await tx.user.findMany({ where: { role: { in: ['admin', 'manager'] }, status: 'active' }, select: { id: true } });
    await tx.notification.createMany({ data: people.map((p) => ({ tenant_id: tenantId, user_id: p.id, kind, payload: { once } })) });
  }

  /** Called inside the approval of a quote, for lines whose item a person stands behind. */
  async record(
    tx: TenantTx,
    p: { tenantId: string; customerId: string; rfqId: string; lines: Array<{ lineId: string; lineNo: number; wording: string; itemId: string; byItself: boolean }>; proposed: MatchResult[] },
  ): Promise<void> {
    const state = await tx.learningState.findUnique({ where: { tenant_id: p.tenantId } });
    if (state?.is_on === false) return;
    const said = new Map(p.proposed.map((m) => [m.lineNo, m.learned]));
    const rows = p.lines
      .filter((l) => l.wording && l.wording.length <= LONGEST)
      .map((l) => ({
        customer: p.customerId,
        wording: l.wording,
        item: l.itemId,
        quote: p.rfqId,
        fingerprint: `line:${l.lineId}`,
        alone: l.byItself,
        said: said.get(l.lineNo)?.itemId ?? null,
        use: said.get(l.lineNo)?.use ?? null,
      }))
      .sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
    if (rows.length === 0) return;
    await tx.$executeRaw`
      INSERT INTO public.learning_examples
        (tenant_id, customer_id, wording, catalog_item_id, source, quote_ref, fingerprint, by_itself, said_item_id, said_use, happened_at)
      SELECT ${p.tenantId}::uuid, r.customer, r.wording, r.item, 'APPROVED', r.quote, r.fingerprint, r.alone, r.said, r.use, now()
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS r(customer uuid, wording text, item uuid, quote text, fingerprint text, alone boolean, said uuid, use text)
      -- The same line in a later version of the quote: what was approved last counts.
      ON CONFLICT (tenant_id, fingerprint) DO UPDATE SET
        customer_id = EXCLUDED.customer_id, wording = EXCLUDED.wording, catalog_item_id = EXCLUDED.catalog_item_id,
        by_itself = EXCLUDED.by_itself, said_item_id = EXCLUDED.said_item_id, said_use = EXCLUDED.said_use,
        happened_at = now(), created_at = now()
    `;
    if (state?.may_fill && !state.paused_at) await this.pauseIfWrong(tx, p.tenantId, state);
  }

  private async pauseIfWrong(tx: TenantTx, tenantId: string, state: LearningState): Promise<void> {
    const live = await this.lately(tx, state.fill_since);
    // Lines it left to a person are judged by themselves too: those were looked at with fresh eyes.
    if (!isTooOftenWrong(live.right, live.answered) && !isTooOftenWrong(live.checksRight, live.checks)) return;
    const { count } = await tx.learningState.updateMany({ where: { tenant_id: tenantId, paused_at: null }, data: { paused_at: new Date() } });
    if (count === 0) return;
    await this.sayPaused(tx, tenantId, { ...live });
  }

  private async sayPaused(tx: TenantTx, tenantId: string, why: object): Promise<void> {
    await this.tell(tx, tenantId, 'learning.paused', new Date().toISOString());
    await this.audit.log(tx, { tenantId, actorType: 'system', actorId: null, action: 'learning.paused', entity: 'learning', entityId: tenantId, after: why });
  }

  /** How its sure answers held up against approved quotes since it was switched on. */
  private async lately(tx: TenantTx, since: Date | null) {
    const [row] = await tx.$queryRaw<Array<{ answered: number; right: number; checks: number; checksRight: number }>>`
      SELECT count(*)::int AS answered, count(*) FILTER (WHERE ok)::int AS "right",
             count(*) FILTER (WHERE said_use = 'check')::int AS checks, count(*) FILTER (WHERE said_use = 'check' AND ok)::int AS "checksRight"
      FROM (SELECT said_use, said_item_id = catalog_item_id AS ok FROM public.learning_examples
            WHERE said_item_id IS NOT NULL AND created_at > ${since ?? new Date(0)} AND (${since === null} OR said_use IN ('filled', 'check'))
            ORDER BY created_at DESC LIMIT ${LATELY}) s
    `;
    return row!;
  }

  async view(tenantId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const state = await tx.learningState.findUnique({ where: { tenant_id: tenantId } });
      const [count] = await tx.$queryRaw<Array<{ all: number; past: number; own: number }>>`
        SELECT count(*)::int AS "all", count(*) FILTER (WHERE source = 'PAST_QUOTE')::int AS past, count(DISTINCT customer_id)::int AS own FROM public.learning_examples
      `;
      const proof = (state?.proof ?? null) as Proof | null;
      const parts = proof ? [proof.repeats, proof.fresh] : [];
      const on = state?.is_on ?? true;
      const imports = await tx.learningImport.findMany({ orderBy: { created_at: 'desc' }, take: 20 });
      const people = await tx.user.findMany({ where: { id: { in: imports.flatMap((i) => i.created_by ?? []) } }, select: { id: true, name: true } });
      return {
        on,
        mayFill: state?.may_fill ?? false,
        state: !on ? ('off' as const) : state?.paused_at ? ('paused' as const) : !isPassed(proof) ? ('learning' as const) : state?.may_fill ? ('filling' as const) : ('ready' as const),
        testing: Boolean(state?.test_asked_at && Date.now() - state.test_asked_at.getTime() < TEST_TAKES && (!state.proved_at || state.proved_at < state.test_asked_at)),
        pausedAt: state?.paused_at ?? null,
        examples: count!.all,
        fromPastQuotes: count!.past,
        customers: count!.own,
        used: Math.min(count!.all, MOST_EXAMPLES),
        test: proof && {
          at: state!.proved_at,
          tested: proof.tested,
          firstRight: share(proof.right, proof.tested),
          alone: parts.reduce((n, x) => n + x.sure, 0),
          aloneRight: parts.reduce((n, x) => n + x.right, 0),
          repeats: proof.repeats,
          fresh: proof.fresh,
        },
        needed: { right: TARGET, inARow: NEEDED },
        live: await this.lately(tx, state?.may_fill ? state.fill_since : null),
        past: { allowed: state?.past_lines ?? PAST_QUOTES.included, askedAt: state?.setup_asked_at ?? null, setup: PAST_QUOTES.setup },
        imports: imports.map((i) => ({ id: i.id, file: i.file_name, lines: i.lines, at: i.created_at, by: people.find((p) => p.id === i.created_by)?.name ?? null })),
      };
    });
  }

  /** The latest lines it learned from, those with these words, or those it got wrong. */
  async entries(tenantId: string, p: { q?: string; wrong: boolean }) {
    const like = `%${(p.q ?? '').trim().toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
    return this.tenancy.withTenant(
      tenantId,
      (tx) => tx.$queryRaw<Array<{ id: string; wording: string; sku: string; name: string; customer: string | null; source: string; at: Date; said: string | null; unused: 'customer' | 'reference' | null }>>`
        SELECT e.id, e.wording, i.sku, i.name, coalesce(c.name, e.customer_named) AS customer, e.source, e.happened_at AS at,
               CASE WHEN e.said_item_id <> e.catalog_item_id THEN s.sku END AS said,
               CASE WHEN NOT coalesce(c.memory_on, true) THEN 'customer' WHEN ${REFUSED} THEN 'reference' END AS unused
        FROM public.learning_examples e
        JOIN public.catalog_items i ON i.tenant_id = e.tenant_id AND i.id = e.catalog_item_id
        LEFT JOIN public.catalog_items s ON s.tenant_id = e.tenant_id AND s.id = e.said_item_id
        LEFT JOIN public.customers c ON c.tenant_id = e.tenant_id AND c.id = e.customer_id
        WHERE (e.wording LIKE ${like} OR lower(i.sku) LIKE ${like} OR lower(coalesce(c.name, e.customer_named)) LIKE ${like}) AND (NOT ${p.wrong} OR e.said_item_id <> e.catalog_item_id)
        ORDER BY e.happened_at DESC, e.id LIMIT ${SHOWN}
      `,
    );
  }

  /** All of it, for the company to keep or to train something else with. */
  async csv(tenantId: string): Promise<string> {
    const rows = await this.tenancy.withTenant(
      tenantId,
      (tx) => tx.$queryRaw<Array<Record<'wording' | 'sku' | 'name' | 'customer' | 'number' | 'source' | 'at', string | null>>>`
        SELECT e.wording, i.sku, i.name, coalesce(c.name, e.customer_named) AS customer, c.erp_customer_id AS number, e.source, to_char(e.happened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS at
        FROM public.learning_examples e
        JOIN public.catalog_items i ON i.tenant_id = e.tenant_id AND i.id = e.catalog_item_id
        LEFT JOIN public.customers c ON c.tenant_id = e.tenant_id AND c.id = e.customer_id
        ORDER BY e.happened_at, e.id
      `,
      { timeoutMs: 60_000 },
    );
    const lines = rows.map((r) => [r.wording, r.sku, r.name, r.number, r.customer, r.source === 'APPROVED' ? 'Approved quote' : 'Past quote', r.at].map((v) => csvCell(v ?? null)).join(','));
    return `${['Buyer wrote', 'Item number', 'Item', 'Customer number', 'Customer', 'From', 'Date'].join(',')}\n${lines.map((l) => `${l}\n`).join('')}`;
  }

  async change(actor: Actor, p: { on?: boolean; fill?: boolean }): Promise<void> {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const now = await this.stateOf(tx, actor.tenantId);
      if (p.fill && !isPassed(now.proof as Proof | null)) {
        throw new AppError('INVALID_TRANSITION', 'It has not passed its test on your own quotes yet', HttpStatus.CONFLICT);
      }
      const data = {
        ...(p.on === undefined ? {} : { is_on: p.on }),
        // Switched on again after a pause, it is judged from here on.
        ...(p.fill === undefined ? {} : { may_fill: p.fill, paused_at: null, fill_since: p.fill ? new Date() : null }),
      };
      await tx.learningState.update({ where: { tenant_id: actor.tenantId }, data });
      await this.log(tx, actor, 'learning.changed', p);
    });
  }

  /** The row of the workspace, held so that two changes follow each other. */
  private async stateOf(tx: TenantTx, tenantId: string): Promise<LearningState> {
    await tx.learningState.createMany({ data: [{ tenant_id: tenantId }], skipDuplicates: true });
    await tx.$queryRaw`SELECT 1 FROM public.learning_state FOR UPDATE`;
    return tx.learningState.findUniqueOrThrow({ where: { tenant_id: tenantId } });
  }

  async forgetOne(actor: Actor, id: string): Promise<void> {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const { count } = await tx.learningExample.deleteMany({ where: { id } });
      if (count === 0) throw new AppError('NOT_FOUND', 'That line is not there any more', HttpStatus.NOT_FOUND);
      await this.log(tx, actor, 'learning.removed', { lines: 1 });
    });
  }

  /** Deletes everything it learned from. Quotes, customers and cross-references stay. */
  async forgetAll(actor: Actor): Promise<{ lines: number }> {
    const gone = await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      await this.stateOf(tx, actor.tenantId);
      const { count: lines } = await tx.learningExample.deleteMany({});
      await tx.learningImport.deleteMany({});
      await forgetTermsFromQuotes(tx);
      await tx.learningState.update({ where: { tenant_id: actor.tenantId }, data: { proof: Prisma.DbNull, proved_at: null, test_asked_at: new Date(), may_fill: false, fill_since: null, paused_at: null } });
      await this.log(tx, actor, 'learning.wiped', { lines });
      return { lines };
    });
    await this.askForTest(actor.tenantId);
    return gone;
  }

  /** Reads a file of past quotes, says which rows can be used, and with `save` learns from them. */
  async importPast(actor: Actor, p: { name: string; content: string; columns?: Record<string, number | null>; save: boolean }) {
    const file = await this.lists.read({ ...actor, ...p, kind: 'past_quotes', keepRecords: true });
    const { records = [], ...check } = file;
    if (check.missing.length > 0) return check;
    const { usable, problems, notes, saved } = await this.tenancy.withTenant(
      actor.tenantId,
      async (tx) => {
        const state = p.save ? await this.stateOf(tx, actor.tenantId) : await tx.learningState.findUnique({ where: { tenant_id: actor.tenantId } });
        const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: actor.tenantId } });
        const pack = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK);
        const itemOf = await this.lists.itemsOf(tx, records.map((r) => r.item));
        const customerOf = await this.lists.customersOf(tx, records.map((r) => r.customer));
        const off = new Set((await tx.customer.findMany({ where: { memory_on: false }, select: { id: true } })).map((c) => c.id));
        const problems: Array<{ row: number; message: string }> = [];
        const unknown = new Set<string>();
        const seen = new Set<string>();
        const now = Date.now();
        // What was approved here is not loaded once more: tested on it, the learner would only repeat what it was told.
        const approved = await tx.$queryRaw<Array<{ customer: string | null; wording: string; item: string; at: Date }>>`
          SELECT customer_id AS customer, wording, catalog_item_id AS item, happened_at AS at FROM public.learning_examples WHERE source = 'APPROVED'
        `;
        const approvedAt = new Map<string, number[]>();
        for (const a of approved) {
          const k = JSON.stringify([a.customer, a.wording, a.item]);
          approvedAt.set(k, [...(approvedAt.get(k) ?? []), a.at.getTime()]);
        }
        const firstHere = approved.reduce((first, a) => Math.min(first, a.at.getTime()), now);
        const times = new Map<string, number>();
        let here = 0;
        const rows = records.flatMap((r, i) => {
          const item = itemOf(r.item);
          const customer = r.customer ? (customerOf(r.customer) ?? null) : null;
          if (r.customer && !customer) unknown.add(r.customer);
          const wording = aliasKey({ raw_text: r.asked, description_raw: r.asked, qty: r.qty }, pack);
          const same = (text: string | null) => Boolean(text) && wordsOf(text!).join(' ') === wordsOf(r.asked).join(' ');
          // Without a quote number and a date, the same row again is taken for another order, not for a copy.
          const like = JSON.stringify([r.customer, r.asked.toLowerCase(), item?.id]);
          const nth = r.quote || r.date ? 0 : (times.get(like) ?? 0);
          times.set(like, nth + 1);
          const key = JSON.stringify([r.quote, r.date, r.customer, r.asked.toLowerCase(), item?.id, nth]);
          const fingerprint = `row:${crypto.createHash('sha256').update(key).digest('hex')}`;
          const wrong = () => {
            if (!item) return `${r.item} is not in the catalog`;
            if (!wording) return 'There is nothing left but a quantity';
            if (wording.length > LONGEST) return `The text is longer than ${LONGEST} characters`;
            if (same(item.name) || same(item.description) || same(item.sku)) return 'This is the text of your item, not what the buyer wrote';
            if (customer && off.has(customer)) return 'Learning is switched off for this customer';
            return seen.has(fingerprint) ? 'The same line is in the file twice' : null;
          };
          const message = wrong();
          if (message) {
            problems.push({ row: r.row, message });
            return [];
          }
          seen.add(fingerprint);
          // Without a date the order of the file is all there is to go by, before anything that was approved here.
          const at = r.date ? Math.min(Date.parse(r.date), now) : firstHere - (records.length - i);
          const twin = (approvedAt.get(JSON.stringify([customer, wording, item!.id])) ?? []).some((t) => !r.date || Math.abs(t - at) < TWO_DAYS);
          if (twin) {
            here += 1;
            return [];
          }
          return [{ customer, named: customer ? null : (r.customer ?? null), wording, item: item!.id, quote: r.quote ?? `row ${r.row} of ${p.name}`, fingerprint, at: new Date(at).toISOString(), dated: r.date !== null }];
        });

        const allowed = state?.past_lines ?? PAST_QUOTES.included;
        const known = new Set(
          (await tx.$queryRaw<Array<{ f: string }>>`SELECT fingerprint AS f FROM public.learning_examples WHERE source = 'PAST_QUOTE'`).map((x) => x.f),
        );
        const added = rows.filter((r) => !known.has(r.fingerprint)).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
        const room = Math.max(0, allowed - known.size);
        const usable = added.slice(0, room);
        const notes: string[] = [];
        const many = (n: number, one: string, more: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;
        if (rows.length > added.length) notes.push(`${many(rows.length - added.length, 'line is', 'lines are')} loaded already and left as ${rows.length - added.length === 1 ? 'it is' : 'they are'}.`);
        if (here) notes.push(`${many(here, 'line was', 'lines were')} approved in Counterdesk and ${here === 1 ? 'is' : 'are'} known already.`);
        if (added.length > usable.length) {
          notes.push(
            `Your workspace can hold ${allowed.toLocaleString('en-US')} lines of past quotes, and ${known.size ? `${many(known.size, 'is', 'are')} loaded` : 'none are loaded'}. ${usable.length ? `The newest ${usable.length.toLocaleString('en-US')} of this file are used.` : 'Remove an earlier file, or ask for the past quotes setup.'}`,
          );
        }
        if (unknown.size) notes.push(`${many(unknown.size, 'customer in the file is', 'customers in the file are')} not in your customer list. Their wording is used for others once two of them wrote the same.`);
        if (usable.some((r) => !r.dated)) notes.push('Some lines have no date. For those the order of the file is used, oldest first, so the test says less about how it will do next.');

        if (!p.save || usable.length === 0) return { usable, problems, notes, saved: null };
        const made = await tx.learningImport.create({ data: { tenant_id: actor.tenantId, file_name: p.name, lines: usable.length, created_by: actor.userId } });
        for (const part of chunks(usable)) {
          await tx.$executeRaw`
            INSERT INTO public.learning_examples (tenant_id, customer_id, customer_named, wording, catalog_item_id, source, quote_ref, fingerprint, import_id, happened_at)
            SELECT ${actor.tenantId}::uuid, r.customer, r.named, r.wording, r.item, 'PAST_QUOTE', r.quote, r.fingerprint, ${made.id}::uuid, r.at
            FROM jsonb_to_recordset(${JSON.stringify(part)}::jsonb)
              AS r(customer uuid, named text, wording text, item uuid, quote text, fingerprint text, at timestamptz)
          `;
        }
        await tx.learningState.update({ where: { tenant_id: actor.tenantId }, data: { test_asked_at: new Date() } });
        await this.log(tx, actor, 'learning.import', { file: p.name, lines: usable.length, leftOut: check.problemCount + problems.length });
        return { usable, problems, notes, saved: { added: usable.length, updated: 0 } };
      },
      { timeoutMs: 120_000 },
    );
    if (saved) await this.askForTest(actor.tenantId);
    const all = [...check.problems, ...problems].sort((a, b) => a.row - b.row);
    return { ...check, ready: usable.length, problems: all.slice(0, SHOWN_PROBLEMS), problemCount: check.problemCount + problems.length, notes: [...check.notes, ...notes], saved };
  }

  /** Takes back everything a file taught. */
  async undoImport(actor: Actor, id: string): Promise<{ lines: number }> {
    const lines = await this.tenancy.withTenant(
      actor.tenantId,
      async (tx) => {
        await this.stateOf(tx, actor.tenantId);
        const made = await tx.learningImport.findFirst({ where: { id } });
        if (!made) throw new AppError('NOT_FOUND', 'That file was removed already', HttpStatus.NOT_FOUND);
        const { count } = await tx.learningExample.deleteMany({ where: { import_id: id } });
        await tx.learningImport.delete({ where: { id } });
        await tx.learningState.update({ where: { tenant_id: actor.tenantId }, data: { test_asked_at: new Date() } });
        await this.log(tx, actor, 'learning.import_undone', { file: made.file_name, lines: count });
        return count;
      },
      { timeoutMs: 60_000 },
    );
    await this.askForTest(actor.tenantId);
    return { lines };
  }

  private async askForTest(tenantId: string): Promise<void> {
    await this.queue.add(PROVE, { tenantId }, { attempts: 5, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: 20 });
  }

  /** The customer wants the paid setup. We see it in the super admin panel and get in touch. */
  async askForSetup(actor: Actor): Promise<void> {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const state = await this.stateOf(tx, actor.tenantId);
      if (state.setup_asked_at) return;
      await tx.learningState.update({ where: { tenant_id: actor.tenantId }, data: { setup_asked_at: new Date() } });
      await this.log(tx, actor, 'learning.setup_asked');
    });
  }

  /** From the super admin panel, once the setup is agreed. Null goes back to what every plan includes. */
  async allowPast(tenantId: string, lines: number | null): Promise<void> {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      await this.stateOf(tx, tenantId);
      await tx.learningState.update({ where: { tenant_id: tenantId }, data: { past_lines: lines, setup_asked_at: null } });
    });
  }

  private log(tx: TenantTx, actor: Actor, action: string, after?: object) {
    return this.audit.log(tx, { tenantId: actor.tenantId, actorType: 'user', actorId: actor.userId, action, entity: 'learning', entityId: actor.tenantId, after });
  }
}
