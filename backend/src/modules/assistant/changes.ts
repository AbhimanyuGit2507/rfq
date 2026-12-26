import { isDeepStrictEqual } from 'node:util';
import { HttpStatus, Injectable } from '@nestjs/common';
import { hasPermission, MONEY_WORDS, type MoneyKind, type MoneyProof, type Permission } from '@cd/contracts';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { assertVisible } from '../auth/request-visibility.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { MoneyService } from '../money/money.service.js';
import { setOutcome } from '../quotations/outcome.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';
import { giveCustomer, giveRequests } from '../workspace/ownership.js';
import type { Args, ToolText } from './tools.js';

/** What the person sees before they say yes: every value as it is and as it will be. */
export interface Preview {
  title: string;
  changes: Array<{ what: string; from: string; to: string }>;
  note?: string;
  link?: string;
}
type Ids = Record<string, string | number | null>;
interface Prepared {
  ids: Ids;
  preview: Preview;
}
interface Change extends ToolText {
  needs: Permission;
  /** Finds the records meant and says what would change. Changes nothing. */
  prepare(tx: TenantTx, who: AuthenticatedSession, args: Args): Promise<Prepared>;
  /** Gives back what was there before, or what was made. */
  run(tx: TenantTx, who: AuthenticatedSession, ids: Ids): Promise<Ids>;
  /** Only while things are as `set` says: what somebody else did since stays. */
  undo(tx: TenantTx, who: AuthenticatedSession, was: Ids, set: Ids): Promise<void>;
}
export interface Undo {
  was: Ids;
  set: Ids;
}

/** Something the model can put right or tell the person: a name nobody has, a quote that is not there. */
export class CannotPropose extends Error {}

const CHANGED_SINCE = 'This has changed in the meantime. Ask again to see how it is now.';
const refuse = (message: string) => new AppError('INVALID_TRANSITION', message, HttpStatus.CONFLICT);

/**
 * The changes the assistant may propose. It can only fill in a card: a person confirms it, with their own rights, and what
 * the card said must still be true at that moment. What is not here it cannot do: approve a quote, change a price, a limit
 * or somebody's rights, send an email, pay, or delete.
 */
@Injectable()
export class AssistantChanges {
  constructor(
    private readonly audit: AuditService,
    private readonly money: MoneyService,
  ) {}

  for(who: AuthenticatedSession): Change[] {
    return who.planEnded ? [] : this.all.filter((c) => hasPermission(who.role, c.needs));
  }

  private find(who: AuthenticatedSession, kind: string): Change {
    const change = this.for(who).find((c) => c.name === kind);
    if (!change) throw new AppError('FORBIDDEN', 'You may not do this', HttpStatus.FORBIDDEN);
    return change;
  }

  prepare(tx: TenantTx, who: AuthenticatedSession, kind: string, args: Args): Promise<Prepared> {
    return this.find(who, kind).prepare(tx, who, args);
  }

  /** Runs what the card shows, or nothing when the records no longer look the way it says. */
  async confirm(tx: TenantTx, who: AuthenticatedSession, kind: string, args: Args, shown: Preview): Promise<Undo> {
    const change = this.find(who, kind);
    let now: Prepared;
    try {
      now = await change.prepare(tx, who, args);
    } catch (err) {
      if (err instanceof CannotPropose) throw refuse(CHANGED_SINCE);
      throw err;
    }
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(now.preview)), shown)) throw refuse(CHANGED_SINCE);
    return { was: await change.run(tx, who, now.ids), set: now.ids };
  }

  undo(tx: TenantTx, who: AuthenticatedSession, kind: string, { was, set }: Undo): Promise<void> {
    return this.find(who, kind).undo(tx, who, was, set);
  }

  private readonly all: Change[] = [
    {
      name: 'propose_reminder', needs: 'quote:edit',
      about: 'Remind the rep to follow up on a sent quote on a given day. The follow-up email is drafted that day and the rep sends it.',
      args: { quote: 'the quote number', day: 'YYYY-MM-DD, after today' },
      prepare: async (tx, who, a) => {
        const q = await this.quote(tx, who, a.quote);
        if (q.status !== 'sent' || q.outcome) throw new CannotPropose('Only a sent quote that is not won or lost can be followed up.');
        const today = new Date().toISOString().slice(0, 10);
        const day = a.day ?? '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || day <= today || Date.parse(day) > Date.now() + 366 * 86_400_000) throw new CannotPropose('The day has to be within a year from now, as YYYY-MM-DD.');
        const planned = await tx.followup.findMany({ where: { quotation_id: q.id, status: { in: ['scheduled', 'drafted'] } }, orderBy: { due_at: 'asc' } });
        const days = [...new Set(planned.map((f) => f.due_at.toISOString().slice(0, 10)))];
        if (days.includes(day)) throw new CannotPropose('There is a reminder on that day already.');
        return {
          ids: { quoteId: q.id, day },
          preview: { title: `Follow up on ${q.quote_number}`, changes: [{ what: 'Reminders', from: days.join(', ') || 'None', to: [...days, day].toSorted().join(', ') }], note: 'You read and send the email yourself.', link: q.link },
        };
      },
      run: async (tx, who, ids) => {
        // The step only has to differ from the other reminders of this quote.
        const { _max } = await tx.followup.aggregate({ where: { quotation_id: String(ids.quoteId) }, _max: { step: true } });
        const made = await tx.followup.create({ data: { tenant_id: who.tenantId, quotation_id: String(ids.quoteId), step: (_max.step ?? 0) + 1, due_at: new Date(`${ids.day}T12:00:00Z`) } });
        return { followupId: made.id };
      },
      undo: async (tx, who, was, set) => {
        await assertVisible(tx, who, 'quotation', String(set.quoteId));
        const { count } = await tx.followup.deleteMany({ where: { id: String(was.followupId), status: { in: ['scheduled', 'drafted'] } } });
        if (!count) throw refuse(CHANGED_SINCE);
      },
    },
    {
      name: 'propose_quote_owner', needs: 'quote:edit',
      about: 'Give a quote, and the request it came from, to a colleague.',
      args: { quote: 'the quote number', person: 'the colleague’s name, me, or nobody' },
      prepare: async (tx, who, a) => {
        const q = await this.quote(tx, who, a.quote);
        const person = await this.person(tx, who, a.person);
        if (person?.status === 'invited') throw new CannotPropose(`${person.name} has not joined yet.`);
        if ((person?.id ?? null) === q.ownerId) throw new CannotPropose('It belongs to them already.');
        return {
          ids: { quoteId: q.id, rfqId: q.rfq_id, from: q.ownerId, to: person?.id ?? null },
          preview: { title: `Give ${q.quote_number} to ${person?.name ?? 'nobody'}`, changes: [{ what: 'Belongs to', from: q.ownerName ?? 'Nobody', to: person?.name ?? 'Nobody' }], link: q.link },
        };
      },
      run: async (tx, who, ids) => {
        await this.giveQuote(tx, who, ids, ids.to as string | null);
        return ids;
      },
      // Whoever gave it away may take it back, also when they no longer see it, as long as nobody has passed it on.
      undo: async (tx, who, was) => {
        const q = await tx.quotation.findUnique({ where: { id: String(was.quoteId) } });
        const r = q?.rfq_id ? await tx.rfq.findUnique({ where: { id: q.rfq_id } }) : null;
        if (!q || (q.owner_user_id ?? r?.owner_user_id ?? null) !== was.to) throw refuse(CHANGED_SINCE);
        await this.giveQuote(tx, who, was, was.from as string | null);
      },
    },
    {
      name: 'propose_customer_rep', needs: 'rules:manage',
      about: 'Give a customer to a rep. New requests from the customer go to that rep.',
      args: { customer: 'the customer’s name', person: 'the rep’s name, me, or nobody' },
      prepare: async (tx, who, a) => {
        const text = (a.customer ?? '').trim();
        const found = text ? await tx.customer.findMany({ where: { is_active: true, name: { contains: text, mode: 'insensitive' } }, take: 10 }) : [];
        const c = found.find((x) => x.name.toLowerCase() === text.toLowerCase()) ?? (found.length === 1 ? found[0] : undefined);
        if (!c) throw new CannotPropose(found.length ? `Several customers match: ${found.map((x) => x.name).join('; ')}.` : 'No customer has that name.');
        const person = await this.person(tx, who, a.person);
        if ((person?.id ?? null) === c.owner_user_id) throw new CannotPropose('It is their customer already.');
        const now = c.owner_user_id ? await tx.user.findUnique({ where: { id: c.owner_user_id } }) : null;
        return {
          ids: { customerId: c.id, from: c.owner_user_id, to: person?.id ?? null },
          preview: { title: `Give ${c.name} to ${person?.name ?? 'nobody'}`, changes: [{ what: 'Rep', from: now?.name ?? 'Nobody', to: person?.name ?? 'Nobody' }], note: 'Requests that are here already stay where they are.', link: `/customers/${c.id}` },
        };
      },
      run: async (tx, who, ids) => {
        await giveCustomer(tx, this.audit, who, String(ids.customerId), ids.to as string | null);
        return ids;
      },
      undo: async (tx, who, was) => {
        const c = await tx.customer.findUnique({ where: { id: String(was.customerId) } });
        if (!c || c.owner_user_id !== was.to) throw refuse(CHANGED_SINCE);
        await giveCustomer(tx, this.audit, who, c.id, was.from as string | null);
      },
    },
    {
      name: 'propose_outcome', needs: 'quote:edit',
      about: 'Note that a quote was won or lost.',
      args: { quote: 'the quote number', outcome: 'won or lost', reason: 'why, in the person’s words, or empty' },
      prepare: async (tx, who, a) => {
        const q = await this.quote(tx, who, a.quote);
        if (q.status !== 'sent') throw new CannotPropose('Only a quote that was sent can be won or lost.');
        if (a.outcome !== 'won' && a.outcome !== 'lost') throw new CannotPropose('The outcome has to be won or lost.');
        if (q.outcome === a.outcome) throw new CannotPropose(`It is noted as ${a.outcome} already.`);
        const reason = (a.reason ?? '').trim().slice(0, 500);
        const planned = await tx.followup.count({ where: { quotation_id: q.id, status: { in: ['scheduled', 'drafted'] } } });
        return {
          ids: { quoteId: q.id, outcome: a.outcome, reason: reason || null, was: q.outcome, wasReason: q.outcome_reason },
          preview: {
            title: `Note ${q.quote_number} as ${a.outcome}`,
            changes: [{ what: 'Outcome', from: q.outcome ? sentence(q.outcome) : 'Open', to: sentence(a.outcome) }, ...(reason !== (q.outcome_reason ?? '') ? [{ what: 'Reason', from: q.outcome_reason || 'None', to: reason || 'None' }] : [])],
            ...(planned ? { note: `${planned === 1 ? 'The planned follow-up is' : `The ${planned} planned follow-ups are`} cancelled.` } : {}),
            link: q.link,
          },
        };
      },
      run: async (tx, who, ids) => {
        await setOutcome(tx, this.audit, who, String(ids.quoteId), ids.outcome as 'won' | 'lost', ids.reason as string | null);
        return ids;
      },
      undo: async (tx, who, was) => {
        await assertVisible(tx, who, 'quotation', String(was.quoteId));
        const { count } = await tx.quotation.updateMany({ where: { id: String(was.quoteId), outcome: String(was.outcome), outcome_reason: was.reason as string | null }, data: { outcome: was.was as string | null, outcome_reason: was.wasReason as string | null } });
        if (!count) throw refuse(CHANGED_SINCE);
        // A draft is written anew, so that it fits the day it is sent.
        if (!was.was) await tx.followup.updateMany({ where: { quotation_id: String(was.quoteId), status: 'cancelled', cancelled_reason: `outcome_${was.outcome}` }, data: { status: 'scheduled', cancelled_reason: null } });
      },
    },
    {
      name: 'propose_quote_look', needs: 'thresholds:manage',
      about: 'Change how every new quote looks to buyers: how long prices are valid, the line at the foot, the terms, the two colors. Give only what should change.',
      args: { valid_days: 'whole number of days', footer: 'the line at the foot', terms: 'the whole text of the terms', main_color: 'like #161f57', accent_color: 'like #2d3fb0' },
      prepare: async (tx, who, a) => {
        const s = await tx.tenantSettings.findUniqueOrThrow({ where: { tenant_id: who.tenantId } });
        const branding = (s.branding ?? {}) as Record<string, string | null>;
        const ids: Ids = {};
        const changes: Preview['changes'] = [];
        const notes: string[] = [];
        if (a.valid_days) {
          const days = Number(a.valid_days);
          if (!Number.isInteger(days) || days < 1 || days > 365) throw new CannotPropose('Prices can be valid for 1 to 365 days.');
          if (days !== s.quote_validity_days) {
            ids.quote_validity_days = days;
            notes.push('The days count for quotes made from now on.');
            changes.push({ what: 'Prices are valid for', from: `${s.quote_validity_days} days`, to: `${days} days` });
          }
        }
        for (const [arg, key, what] of LOOK) {
          const to = a[arg]?.trim();
          if (!to || to === (branding[key] ?? '')) continue;
          if (arg.endsWith('color') && !/^#[0-9a-f]{6}$/i.test(to)) throw new CannotPropose('A color has to be written like #161f57.');
          if (to.length > 2000) throw new CannotPropose('That text is too long.');
          ids[key] = to;
          changes.push({ what, from: branding[key] || 'As it comes', to });
        }
        if (!changes.length) throw new CannotPropose('Nothing would change.');
        if (Object.keys(ids).some((k) => k !== 'quote_validity_days')) notes.push('The look counts for every PDF made from now on, also of open quotes.');
        return { ids, preview: { title: 'Change how your quotes look', changes, note: notes.join(' '), link: '/settings' } };
      },
      run: (tx, who, ids) => this.look(tx, who, ids),
      undo: async (tx, who, was, set) => {
        const now = await tx.tenantSettings.findUniqueOrThrow({ where: { tenant_id: who.tenantId } });
        const values = { ...((now.branding ?? {}) as Ids), quote_validity_days: now.quote_validity_days };
        if (Object.entries(set).some(([k, v]) => values[k as keyof typeof values] !== v)) throw refuse(CHANGED_SINCE);
        await this.look(tx, who, was);
      },
    },
    {
      name: 'propose_finding_settled', needs: 'money:view',
      about: 'Mark one exception from the exception reports as resolved, or dismiss it.',
      args: { id: 'its id from money_findings', as: 'done or not_a_problem', note: 'a short note, or empty' },
      prepare: async (tx, _who, a) => {
        const f = /^[0-9a-f-]{36}$/i.test(a.id ?? '') ? await tx.moneyFinding.findUnique({ where: { id: a.id } }) : null;
        if (!f) throw new CannotPropose('No exception has that id. Look it up with money_findings first.');
        if (f.status !== 'open') throw new CannotPropose('It is not open any more.');
        if (a.as !== 'done' && a.as !== 'not_a_problem') throw new CannotPropose('It has to be done or not_a_problem.');
        const note = (a.note ?? '').trim().slice(0, 500);
        return {
          ids: { id: f.id, status: a.as === 'done' ? 'done' : 'dismissed', note: note || null },
          preview: {
            title: `${MONEY_WORDS[f.kind as MoneyKind].name}: ${(f.proof as unknown as MoneyProof).title}`,
            changes: [{ what: 'Status', from: 'Open', to: a.as === 'done' ? 'Dealt with' : 'Not a problem' }, ...(note ? [{ what: 'Note', from: 'None', to: note }] : [])],
            link: '/exceptions',
          },
        };
      },
      run: async (tx, who, ids) => {
        await this.money.settleIn(tx, { tenantId: who.tenantId, userId: who.userId, id: String(ids.id), status: ids.status as 'done' | 'dismissed', note: ids.note as string | null });
        return ids;
      },
      undo: async (tx, who, _was, set) => {
        const f = await tx.moneyFinding.findUnique({ where: { id: String(set.id) } });
        if (f?.status !== set.status || f?.note !== set.note || f?.settled_by !== who.userId) throw refuse(CHANGED_SINCE);
        await this.money.settleIn(tx, { tenantId: who.tenantId, userId: who.userId, id: String(set.id), status: 'open' });
      },
    },
  ];

  private async quote(tx: TenantTx, who: AuthenticatedSession, number: string | undefined) {
    const q = number ? await tx.quotation.findFirst({ where: { quote_number: { equals: number.trim(), mode: 'insensitive' } } }) : null;
    // Not there and not theirs read the same, so that nobody learns of a colleague's quote this way.
    const none = new CannotPropose('There is no quote with that number.');
    if (!q) throw none;
    await assertVisible(tx, who, 'quotation', q.id).catch(() => {
      throw none;
    });
    const rfq = q.rfq_id ? await tx.rfq.findUnique({ where: { id: q.rfq_id }, select: { owner_user_id: true } }) : null;
    const ownerId = q.owner_user_id ?? rfq?.owner_user_id ?? null;
    const owner = ownerId ? await tx.user.findUnique({ where: { id: ownerId }, select: { name: true } }) : null;
    return { ...q, ownerId, ownerName: owner?.name ?? null, link: q.rfq_id ? `/rfq/${q.rfq_id}` : `/quote/${q.id}/preview` };
  }

  private async person(tx: TenantTx, who: AuthenticatedSession, name: string | undefined) {
    const text = (name ?? '').trim().toLowerCase();
    if (!text) throw new CannotPropose('Say who.');
    if (/^(nobody|no one|none)$/.test(text)) return null;
    const people = await tx.user.findMany({ where: { status: { not: 'disabled' }, role: { not: 'readonly' } }, select: { id: true, name: true, email: true, status: true } });
    const exact = people.filter((p) => (text === 'me' ? p.id === who.userId : p.name.toLowerCase() === text || p.email.toLowerCase() === text));
    const found = exact.length ? exact : people.filter((p) => p.name.toLowerCase().includes(text));
    if (found.length === 1) return found[0]!;
    throw new CannotPropose(found.length ? `Several people match: ${found.map((p) => `${p.name} (${p.email})`).join('; ')}.` : `Nobody here has that name. There are: ${people.map((p) => p.name).join('; ')}.`);
  }

  private async giveQuote(tx: TenantTx, who: AuthenticatedSession, ids: Ids, to: string | null): Promise<void> {
    if (ids.rfqId) await giveRequests(tx, who, [String(ids.rfqId)], to);
    else await tx.quotation.update({ where: { id: String(ids.quoteId) }, data: { owner_user_id: to } });
  }

  /** Sets what is given and gives back what was there. */
  private async look(tx: TenantTx, who: AuthenticatedSession, to: Ids): Promise<Ids> {
    const before = await tx.tenantSettings.findUniqueOrThrow({ where: { tenant_id: who.tenantId } });
    const branding = (before.branding ?? {}) as Record<string, string | null>;
    const { quote_validity_days: days, ...looks } = to;
    const after = await tx.tenantSettings.update({
      where: { tenant_id: who.tenantId },
      data: { ...(days ? { quote_validity_days: Number(days) } : {}), branding: { ...branding, ...looks }, updated_at: new Date() },
    });
    await this.audit.log(tx, { tenantId: who.tenantId, actorType: 'user', actorId: who.userId, action: 'settings.update', entity: 'tenant_settings', entityId: after.id, before, after });
    return { ...(days ? { quote_validity_days: before.quote_validity_days } : {}), ...Object.fromEntries(Object.keys(looks).map((k) => [k, branding[k] ?? null])) };
  }
}

const LOOK = [
  ['footer', 'footerNote', 'Line at the foot'],
  ['terms', 'termsText', 'Terms'],
  ['main_color', 'primaryColor', 'Main color'],
  ['accent_color', 'accentColor', 'Accent color'],
] as const;
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
