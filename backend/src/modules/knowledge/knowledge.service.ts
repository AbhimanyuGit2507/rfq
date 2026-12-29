import { HttpStatus, Injectable } from '@nestjs/common';
import type { MatchResult } from '@cd/contracts';
import { generalWords, problemWithTerm, readTerms, sharedTerms, type Terms } from '@cd/vertical-packs';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import { chunks } from '../../common/chunks.js';
import { csvCell } from '../admin/exports.service.js';
import { AuditService } from '../audit/audit.service.js';
import { MeaningService } from '../catalog/meaning.service.js';
import { ListsService } from '../lists/lists.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';

type Actor = { tenantId: string; userId: string };

/** So many different quotes have to agree before a pair is put to a person. */
const QUOTES_NEEDED = 2;
const QUOTES_KEPT = 20;
const MOST_ENTRIES = 5_000;
const SHOWN = 50;
const SHOWN_SUGGESTIONS = 30;
const SHOWN_PROBLEMS = 200;
/** Companies whose terms one process keeps ready. */
const COMPANIES_KEPT = 100;

/** The same wordings in any order and spelling are one entry. */
const fingerprintOf = (wordings: readonly string[]) => [...new Set(wordings.map((w) => generalWords(w).join(' ')))].sort().join('|');
/** An entry of the shared list that this company switched off. */
const switchedOff = (key: string) => `shared:${key}`;
const tidy = (wordings: readonly string[]) => {
  const seen = new Set<string>();
  return wordings.map((w) => w.replace(/\s+/g, ' ').trim()).filter((w) => w && !seen.has(w.toLowerCase()) && seen.add(w.toLowerCase()));
};

/**
 * Wordings that mean the same product, material or finish: a shared list for every company, the company's own, and
 * pairs read from its approved quotes that count once somebody agrees (ADR-050).
 */
@Injectable()
export class KnowledgeService {
  private readonly kept = new Map<string, { stamp: string; terms: Terms }>();
  private everyone: Terms | null = null;

  constructor(
    private readonly tenancy: TenancyService,
    private readonly lists: ListsService,
    private readonly meanings: MeaningService,
    private readonly audit: AuditService,
  ) {}

  /** What counts as the same for one company now. */
  async termsOf(tenantId: string): Promise<Terms> {
    return this.tenancy.withTenant(tenantId, (tx) => this.termsIn(tx, tenantId));
  }

  async termsIn(tx: TenantTx, tenantId: string): Promise<Terms> {
    const [now] = await tx.$queryRaw<Array<{ stamp: string; n: number }>>`
      SELECT count(*)::int AS n, count(*) || ' ' || coalesce(max(updated_at)::text, '') AS stamp FROM public.knowledge_terms WHERE status IN ('active', 'off')`;
    if (now!.n === 0) return (this.everyone ??= readTerms(sharedTerms()));
    const kept = this.kept.get(tenantId);
    this.kept.delete(tenantId);
    if (kept?.stamp === now!.stamp) {
      // Used last, so it is the last to go.
      this.kept.set(tenantId, kept);
      return kept.terms;
    }
    const rows = await tx.knowledgeTerm.findMany({ where: { status: { in: ['active', 'off'] } }, select: { wordings: true, status: true, fingerprint: true } });
    const off = new Set(rows.filter((r) => r.status === 'off').map((r) => r.fingerprint));
    const own = rows.filter((r) => r.status === 'active').map((r) => ({ wordings: r.wordings, own: true }));
    const terms = readTerms([...sharedTerms().filter((s) => !off.has(switchedOff(s.key))), ...own]);
    this.kept.set(tenantId, { stamp: now!.stamp, terms });
    if (this.kept.size > COMPANIES_KEPT) this.kept.delete(this.kept.keys().next().value!);
    return terms;
  }

  async view(tenantId: string) {
    const search = await this.meanings.progress(tenantId);
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const own = await tx.knowledgeTerm.findMany({ where: { status: 'active' }, orderBy: [{ updated_at: 'desc' }, { id: 'asc' }] });
      const off = await tx.knowledgeTerm.count({ where: { status: 'off' } });
      const suggested = await tx.$queryRaw<Array<{ id: string; wordings: string[]; quotes: number; example: { sku: string; name: string } | null }>>`
        SELECT id, wordings, cardinality(quotes)::int AS quotes, example FROM public.knowledge_terms
        WHERE status = 'suggested' AND cardinality(quotes) >= ${QUOTES_NEEDED} ORDER BY cardinality(quotes) DESC, updated_at DESC, id LIMIT ${SHOWN_SUGGESTIONS}`;
      const people = await tx.user.findMany({ where: { id: { in: own.flatMap((o) => o.decided_by ?? []) } }, select: { id: true, name: true } });
      const terms = await this.termsIn(tx, tenantId);
      return {
        suggested,
        own: own.map((o) => ({
          id: o.id,
          wordings: o.wordings,
          source: o.source as 'person' | 'file' | 'quotes',
          by: people.find((p) => p.id === o.decided_by)?.name ?? null,
          at: o.updated_at,
          // They stand in two entries, so neither is taken for granted.
          unclear: o.wordings.filter((w) => terms.meanings(w) > 1),
        })),
        shared: { entries: sharedTerms().length, off },
        search,
      };
    });
  }

  /** The shared list, or the entries with these words. */
  async shared(tenantId: string, p: { q?: string; off: boolean }) {
    const rows = await this.tenancy.withTenant(tenantId, (tx) => tx.knowledgeTerm.findMany({ where: { status: 'off' }, select: { fingerprint: true } }));
    const off = new Set(rows.map((r) => r.fingerprint));
    const q = (p.q ?? '').trim().toLowerCase();
    const words = generalWords(q).join(' ');
    const found = sharedTerms().filter(
      (s) => (!p.off || off.has(switchedOff(s.key))) && (!q || s.wordings.some((w) => w.toLowerCase().includes(q) || (words !== '' && generalWords(w).join(' ').includes(words)))),
    );
    return { total: found.length, items: found.slice(0, SHOWN).map((s) => ({ ...s, on: !off.has(switchedOff(s.key)) })) };
  }

  async switchShared(actor: Actor, key: string, on: boolean): Promise<void> {
    const entry = sharedTerms().find((s) => s.key === key);
    if (!entry) throw new AppError('NOT_FOUND', 'That entry is not in the shared list any more', HttpStatus.NOT_FOUND);
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const { count } = on
        ? await tx.knowledgeTerm.deleteMany({ where: { fingerprint: switchedOff(key) } })
        : await tx.knowledgeTerm.createMany({
            data: [{ tenant_id: actor.tenantId, wordings: entry.wordings.slice(0, 20), fingerprint: switchedOff(key), status: 'off', source: 'person', decided_by: actor.userId }],
            skipDuplicates: true,
          });
      if (count) await this.log(tx, actor, on ? 'terms.shared_on' : 'terms.shared_off', null, { wordings: entry.wordings });
    });
  }

  private checked(wordings: readonly string[]): string[] {
    const clean = tidy(wordings);
    const problem = problemWithTerm(clean);
    if (problem) throw new AppError('VALIDATION_FAILED', problem, HttpStatus.BAD_REQUEST);
    return clean;
  }

  async add(actor: Actor, wordings: readonly string[]): Promise<void> {
    const clean = this.checked(wordings);
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      await this.roomFor(tx, 1);
      const [row] = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.knowledge_terms (tenant_id, wordings, fingerprint, status, source, decided_by)
        VALUES (${actor.tenantId}::uuid, ${clean}, ${fingerprintOf(clean)}, 'active', 'person', ${actor.userId}::uuid)
        ON CONFLICT (tenant_id, fingerprint) DO UPDATE
          SET status = 'active', wordings = EXCLUDED.wordings, source = 'person', decided_by = EXCLUDED.decided_by, updated_at = clock_timestamp()
          WHERE public.knowledge_terms.status <> 'active'
        RETURNING id`;
      if (!row) throw new AppError('VERSION_CONFLICT', 'These wordings are already an entry of yours', HttpStatus.CONFLICT);
      await this.log(tx, actor, 'terms.added', row.id, { wordings: clean });
    });
  }

  private async roomFor(tx: TenantTx, more: number): Promise<void> {
    const now = await tx.knowledgeTerm.count({ where: { status: 'active' } });
    if (now + more > MOST_ENTRIES) throw new AppError('VALIDATION_FAILED', `There is room for ${MOST_ENTRIES.toLocaleString('en-US')} entries, and you have ${now.toLocaleString('en-US')}`, HttpStatus.BAD_REQUEST);
  }

  /** Other wordings, or a yes or no to a suggestion. */
  async change(actor: Actor, id: string, p: { wordings?: string[]; accept?: boolean }): Promise<void> {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const row = await tx.knowledgeTerm.findFirst({ where: { id, status: { in: ['active', 'suggested'] } } });
      if (!row) throw new AppError('NOT_FOUND', 'That entry is not there any more', HttpStatus.NOT_FOUND);
      const refused = p.accept === false;
      const wordings = refused ? row.wordings : this.checked(p.wordings ?? row.wordings);
      const fingerprint = fingerprintOf(wordings);
      if (!refused && (await tx.knowledgeTerm.count({ where: { fingerprint, status: 'active', id: { not: id } } }))) {
        throw new AppError('VERSION_CONFLICT', 'These wordings are already an entry of yours', HttpStatus.CONFLICT);
      }
      if (!refused) await tx.knowledgeTerm.deleteMany({ where: { fingerprint, id: { not: id } } });
      await tx.$executeRaw`
        UPDATE public.knowledge_terms SET wordings = ${wordings}, fingerprint = ${fingerprint}, status = ${refused ? 'dismissed' : 'active'},
          decided_by = ${actor.userId}::uuid, updated_at = clock_timestamp() WHERE id = ${id}::uuid`;
      const action = refused ? 'terms.dismissed' : row.status === 'suggested' ? 'terms.accepted' : 'terms.changed';
      await this.log(tx, actor, action, id, { wordings }, { wordings: row.wordings });
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const row = await tx.knowledgeTerm.findFirst({ where: { id, status: 'active' } });
      if (!row) throw new AppError('NOT_FOUND', 'That entry is not there any more', HttpStatus.NOT_FOUND);
      // One that came from quotes would only come back as a suggestion.
      if (row.source === 'quotes') await tx.knowledgeTerm.update({ where: { id }, data: { status: 'dismissed', decided_by: actor.userId, updated_at: new Date() } });
      else await tx.knowledgeTerm.delete({ where: { id } });
      await this.log(tx, actor, 'terms.removed', id, undefined, { wordings: row.wordings });
    });
  }

  /** A sheet with one entry in each row and a wording in each cell, the company's usual name first. */
  async addFile(actor: Actor, p: { name: string; content: string }) {
    const rows = await this.lists.rowsOf(actor.tenantId, p.name, Buffer.from(p.content, 'base64'));
    const problems: Array<{ row: number; message: string }> = [];
    const entries = new Map<string, string[]>();
    const isHeader = /^(?:our name|usual name|name|item|term|wording)s?$/i;
    rows.forEach((cells, i) => {
      const wordings = tidy(cells.map((c) => c ?? ''));
      if (wordings.length === 0 || (i === 0 && isHeader.test(wordings[0]!))) return;
      const problem = problemWithTerm(wordings);
      if (problem) problems.push({ row: i + 1, message: problem });
      else entries.set(fingerprintOf(wordings), wordings);
    });
    if (entries.size === 0 && problems.length === 0) throw new AppError('VALIDATION_FAILED', 'The file has no wordings in it', HttpStatus.BAD_REQUEST);
    const added = await this.tenancy.withTenant(
      actor.tenantId,
      async (tx) => {
        await this.roomFor(tx, entries.size);
        let n = 0;
        for (const part of chunks([...entries].map(([fingerprint, wordings]) => ({ fingerprint, wordings })))) {
          n += await tx.$executeRaw`
            INSERT INTO public.knowledge_terms (tenant_id, wordings, fingerprint, status, source, decided_by)
            SELECT ${actor.tenantId}::uuid, r.wordings, r.fingerprint, 'active', 'file', ${actor.userId}::uuid
            FROM jsonb_to_recordset(${JSON.stringify(part)}::jsonb) AS r(fingerprint text, wordings text[])
            ON CONFLICT (tenant_id, fingerprint) DO UPDATE
              SET status = 'active', source = 'file', decided_by = EXCLUDED.decided_by, updated_at = clock_timestamp()
              WHERE public.knowledge_terms.status <> 'active'`;
        }
        if (n) await this.log(tx, actor, 'terms.file', null, { file: p.name, added: n });
        return n;
      },
      { timeoutMs: 60_000 },
    );
    return { added, already: entries.size - added, problems: problems.slice(0, SHOWN_PROBLEMS), problemCount: problems.length };
  }

  /** In the form `addFile` reads. */
  async csv(tenantId: string): Promise<string> {
    const rows = await this.tenancy.withTenant(tenantId, (tx) => tx.knowledgeTerm.findMany({ where: { status: 'active' }, orderBy: { created_at: 'asc' }, select: { wordings: true } }));
    const most = Math.max(2, ...rows.map((r) => r.wordings.length));
    const head = ['Our name', ...Array.from({ length: most - 1 }, (_, i) => `Also called ${i + 1}`)];
    return [head, ...rows.map((r) => r.wordings)].map((cells) => `${cells.map(csvCell).join(',')}\n`).join('');
  }

  /**
   * Called inside the approval of a quote. Where the model named the item and only a wording was open, the approved
   * item says that the two mean the same. It counts for nothing until enough quotes agree and a person does too.
   */
  async record(tx: TenantTx, p: { tenantId: string; rfqId: string; approved: Array<{ lineNo: number; itemId: string }>; proposed: readonly MatchResult[] }): Promise<void> {
    const state = await tx.learningState.findUnique({ where: { tenant_id: p.tenantId }, select: { is_on: true } });
    if (state?.is_on === false) return;
    const itemOf = new Map(p.approved.map((a) => [a.lineNo, a.itemId]));
    const pairs = new Map<string, { itemId: string; wordings: string[] }>();
    for (const m of p.proposed) {
      if (!m.unsure || itemOf.get(m.lineNo) !== m.unsure.itemId) continue;
      for (const pair of m.unsure.pairs) {
        // The company's name first, so that it adds to what the shared list has for it.
        const wordings = tidy([pair.item, pair.buyer]);
        if (!problemWithTerm(wordings)) pairs.set(fingerprintOf(wordings), { itemId: m.unsure.itemId, wordings });
      }
    }
    if (pairs.size === 0) return;
    const items = await tx.catalogItem.findMany({ where: { id: { in: [...pairs.values()].map((x) => x.itemId) } }, select: { id: true, sku: true, name: true } });
    // In one order, so that two approvals at once do not wait for each other.
    for (const [fingerprint, { itemId, wordings }] of [...pairs].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const item = items.find((i) => i.id === itemId);
      const example = item ? JSON.stringify({ sku: item.sku, name: item.name }) : null;
      await tx.$executeRaw`
        INSERT INTO public.knowledge_terms AS t (tenant_id, wordings, fingerprint, status, source, quotes, example)
        VALUES (${p.tenantId}::uuid, ${wordings}, ${fingerprint}, 'suggested', 'quotes', ARRAY[${p.rfqId}::uuid], ${example}::jsonb)
        ON CONFLICT (tenant_id, fingerprint) DO UPDATE
          SET quotes = (array_prepend(${p.rfqId}::uuid, t.quotes))[1:${QUOTES_KEPT}::int], example = EXCLUDED.example, updated_at = clock_timestamp()
          WHERE t.status = 'suggested' AND NOT ${p.rfqId}::uuid = ANY (t.quotes)`;
    }
  }

  /** How buyers wrote these items before and a person agreed, for the model to compare a new line with. Names nobody. */
  async askedAs(tx: TenantTx, customerId: string | null, itemIds: readonly string[]): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    if (itemIds.length === 0) return found;
    const rows = await tx.$queryRaw<Array<{ item: string; wording: string }>>`
      SELECT item, wording FROM (
        SELECT item, wording, row_number() OVER (PARTITION BY item ORDER BY own DESC, n DESC, wording) AS place
        FROM (
          SELECT a.catalog_item_id AS item, a.raw_text_norm AS wording, bool_or(coalesce(a.customer_id = ${customerId}::uuid, false)) AS own, sum(a.confirmations) AS n
          FROM public.sku_aliases a LEFT JOIN public.customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
          WHERE a.catalog_item_id = ANY (${[...new Set(itemIds)]}::uuid[]) AND a.status = 'active' AND a.confirmations > 0
            AND coalesce(c.memory_on, true) AND length(a.raw_text_norm) <= 120
          GROUP BY 1, 2
        ) w
      ) r WHERE place <= 3 ORDER BY item, place`;
    for (const r of rows) found.set(r.item, [...(found.get(r.item) ?? []), r.wording]);
    return found;
  }

  private log(tx: TenantTx, actor: Actor, action: string, id: string | null, after?: Prisma.InputJsonObject, before?: Prisma.InputJsonObject) {
    return this.audit.log(tx, { tenantId: actor.tenantId, actorType: 'user', actorId: actor.userId, action, entity: 'term', entityId: id ?? actor.tenantId, before, after });
  }
}
