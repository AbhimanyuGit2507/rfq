import { isDeepStrictEqual } from 'node:util';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ROLE_WORDS } from '@cd/contracts';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import { reportError } from '../../common/error-tracking.js';
import { logJson } from '../../common/logger.js';
import { AuditService } from '../audit/audit.service.js';
import { assertVisible } from '../auth/request-visibility.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { LlmService } from '../llm/llm.service.js';
import type { AssistantOutput } from '../llm/llm.types.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { FinalError, PlanEndedError } from '../understanding/final-error.js';
import { AssistantChanges, CannotPropose, type Preview, type Undo } from './changes.js';
import { calculate, KnownNumbers } from './numbers.js';
import { type Args, AssistantTools, type Source } from './tools.js';

const MOST_STEPS = 7;
const MOST_CALLS = 4;
const MOST_CARDS = 5;
/** A step that was paid for runs to its end, also when the person has asked something else meanwhile. */
const MOST_AT_ONCE = 3;
/** No new step after this. An answer that is still not there after GIVEN_UP will not come: the app was restarted. */
const NO_NEW_STEP_MS = 150_000;
const GIVEN_UP_MS = 6 * 60_000;
const MOST_TEXT = 24_000;
/** Sums need these, and they say nothing about the business. */
const FREE_IN_SUMS = [1, 12, 100, 365];

/** Kept with an answer: what was looked at, the records it names, and the numbers nobody could trace. */
interface Kept {
  looked: string[];
  sources?: Source[];
  unchecked?: string[];
  next?: string[];
}

@Injectable()
export class AssistantService {
  /** How many questions of a person are being worked on in this process. */
  private readonly running = new Map<string, number>();

  constructor(
    private readonly tenancy: TenancyService,
    private readonly llm: LlmService,
    private readonly tools: AssistantTools,
    private readonly changes: AssistantChanges,
    private readonly audit: AuditService,
  ) {}

  /** Takes a question and answers it in the background. The page asks for the message until it is done. */
  async ask(who: AuthenticatedSession, p: { conversationId?: string; question: string; page?: string }): Promise<{ conversationId: string; messageId: string }> {
    const running = this.running.get(who.userId) ?? 0;
    if (running >= MOST_AT_ONCE) throw new AppError('RATE_LIMITED', 'Wait a few seconds, then ask again', HttpStatus.TOO_MANY_REQUESTS);
    this.running.set(who.userId, running + 1);
    const over = () => {
      const left = this.running.get(who.userId)! - 1;
      if (left) this.running.set(who.userId, left);
      else this.running.delete(who.userId);
    };
    try {
      const { work, ...made } = await this.take(who, p);
      void work().catch((err: unknown) => this.fail(who, made.messageId, err)).finally(over);
      return made;
    } catch (err) {
      over();
      throw err;
    }
  }

  private async take(who: AuthenticatedSession, p: { conversationId?: string; question: string; page?: string }) {
    const { conversationId, messageId, earlier, page } = await this.tenancy.withTenant(who.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`assistant:${who.userId}`}))`;
      if (p.conversationId) await this.own(tx, who, p.conversationId);
      await this.stopIn(tx, who);
      const conversation = p.conversationId
        ? await tx.copilotConversation.update({ where: { id: p.conversationId }, data: { updated_at: new Date() } })
        : await tx.copilotConversation.create({ data: { tenant_id: who.tenantId, user_id: who.userId, title: p.question.slice(0, 80) } });
      const earlier = await tx.copilotMessage.findMany({ where: { conversation_id: conversation.id, status: 'done' }, orderBy: { created_at: 'desc' }, take: 8, include: { actions: true } });
      const asked = new Date();
      await tx.copilotMessage.create({ data: { tenant_id: who.tenantId, conversation_id: conversation.id, role: 'user', content: p.question, created_at: asked } });
      const answer = await tx.copilotMessage.create({
        data: { tenant_id: who.tenantId, conversation_id: conversation.id, role: 'assistant', content: '', status: 'working', created_at: new Date(asked.getTime() + 1) },
      });
      return { conversationId: conversation.id, messageId: answer.id, earlier: earlier.reverse(), page: await this.pageInWords(tx, who, p.page) };
    });
    return { conversationId, messageId, work: () => this.work(who, { ...p, page, messageId, earlier }) };
  }

  /** One question at a time: a new one, or the Stop button, ends the one before. Its loop notices before its next step. */
  private stopIn(tx: TenantTx, who: AuthenticatedSession) {
    return tx.copilotMessage.updateMany({ where: { status: 'working', conversation: { user_id: who.userId } }, data: { status: 'failed', content: 'Stopped.' } });
  }

  async stop(who: AuthenticatedSession): Promise<void> {
    await this.tenancy.withTenant(who.tenantId, (tx) => this.stopIn(tx, who));
  }

  private async work(
    who: AuthenticatedSession,
    p: { question: string; page: string | null; messageId: string; earlier: Array<{ role: string; content: string; tool_calls: unknown; actions: Array<{ preview: unknown; status: string }> }> },
  ): Promise<void> {
    const started = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    const tools = this.tools.for(who);
    const changes = this.changes.for(who);
    const known = new KnownNumbers();
    known.addText(p.question);
    known.add(today);
    if (p.page) known.addText(p.page);
    // An earlier answer counts only when its own numbers were traced.
    for (const m of p.earlier) if (m.role === 'user' || !(m.tool_calls as Kept | null)?.unchecked?.length) known.addText(m.content);

    const input = {
      today,
      weekday: new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }),
      person: { name: who.name, role: ROLE_WORDS[who.role].name },
      ...(p.page ? { looking_at: p.page } : {}),
      // Told, so that it says "your role does not see this" and not that it does not exist.
      not_for_this_role: this.tools.hidden(who),
      tools: [...tools, CALCULATE, ...changes].map(({ name, about, args }) => ({ name, about, args: Object.entries(args).map(([key, value]) => ({ key, value })) })),
      conversation: p.earlier.map((m) => ({
        from: m.role === 'user' ? 'person' : 'assistant', text: m.content,
        ...(m.actions.length ? { cards: m.actions.map((a) => ({ title: (a.preview as Preview).title, status: a.status })) } : {}),
      })),
      question: p.question,
    };
    const done: Array<{ tool: string; args: Args; result: string }> = [];
    const kept: Kept = { looked: [] };
    const sources: Source[] = [];
    const cards: Array<{ kind: string; args: Args; preview: Preview }> = [];
    let sentBack: string | undefined;

    for (let n = 1; n <= MOST_STEPS; n++) {
      const isLast = n === MOST_STEPS || Date.now() - started > NO_NEW_STEP_MS;
      const step = {
        ...input,
        // Written the way the model has to write its own calls: it copies what it sees.
        results: done.map((d) => ({ ...d, args: Object.entries(d.args).map(([key, value]) => ({ key, value })) })),
        ...(sentBack ? { sent_back: sentBack } : {}),
        ...(isLast ? { last_step: 'Answer now with what you have.' } : {}),
      };
      const { output } = await this.think(who, step);
      if (!(await this.isWorking(who, p.messageId))) return;
      // Asking for the same thing again beside an answer is a model repeating itself: the answer counts.
      const calls = output.calls.filter((c) => !done.some((d) => d.tool === c.tool && isDeepStrictEqual(d.args, c.args)));
      if ((calls.length || (output.calls.length && !output.answer.trim())) && !isLast) {
        if (!calls.length) sentBack = 'You asked for that already. It is under "results".';
        for (const call of calls.slice(0, MOST_CALLS)) {
          const tool = tools.find((t) => t.name === call.tool);
          if (tool && !kept.looked.includes(tool.said)) {
            kept.looked.push(tool.said);
            await this.save(who, p.messageId, { tool_calls: kept as object });
          }
          const result = await this.call(who, call.tool, call.args, { known, sources, cards });
          done.push({ ...call, result: result.length > MOST_TEXT ? `${result.slice(0, MOST_TEXT)} … (cut off: ask for less)` : result });
        }
        continue;
      }
      const answer = output.answer.trim();
      const unknown = known.unknownIn(answer);
      if ((unknown.length || !answer) && !sentBack && !isLast) {
        sentBack = answer
          ? `You wrote: ${answer}\nThese numbers are in no result: ${unknown.join(', ')}. Copy numbers exactly, use the calculate tool for sums, or leave them out.`
          : 'The answer was empty.';
        continue;
      }
      kept.unchecked = unknown;
      kept.sources = named(sources, answer);
      kept.next = output.next.map((n) => n.trim()).filter((n) => n && n.length <= 120).slice(0, 3);
      await this.tenancy.withTenant(who.tenantId, async (tx) => {
        const { count } = await tx.copilotMessage.updateMany({ where: { id: p.messageId, status: 'working' }, data: { content: answer || 'I have no answer to that.', tool_calls: kept as object, status: 'done' } });
        if (!count) return;
        for (const c of cards) {
          await tx.assistantAction.create({
            data: { tenant_id: who.tenantId, message_id: p.messageId, user_id: who.userId, kind: c.kind, params: c.args, preview: c.preview as unknown as Prisma.InputJsonObject },
          });
        }
        await this.audit.log(tx, { tenantId: who.tenantId, actorType: 'user', actorId: who.userId, action: 'assistant.asked', entity: 'copilot_message', entityId: p.messageId, after: { looked: kept.looked, cards: cards.length } });
      });
      return;
    }
  }

  /** Tries a step twice: now and then a model writes something the provider throws out, and the next try is fine. */
  private async think(who: AuthenticatedSession, input: object) {
    const run = () => this.llm.run<AssistantOutput>('assistant', input, { tenantId: who.tenantId });
    try {
      return await run();
    } catch (err) {
      if (err instanceof PlanEndedError || err instanceof FinalError) throw err;
      logJson('warn', 'The assistant tries a step again', { tenantId: who.tenantId, err: (err as Error).message });
      return run();
    }
  }

  /** What came of one call, as text for the model. A problem is told to it, so that it can put it right or say so. */
  private async call(
    who: AuthenticatedSession,
    name: string,
    args: Args,
    so: { known: KnownNumbers; sources: Source[]; cards: Array<{ kind: string; args: Args; preview: Preview }> },
  ): Promise<string> {
    const filled = Object.fromEntries(Object.entries(args).filter(([, v]) => v.trim() !== ''));
    if (name === CALCULATE.name) {
      const own = so.known.unknownIn(filled.sum ?? '').filter((n) => !FREE_IN_SUMS.includes(Number(n.replace(/[$,%\s-]/g, ''))));
      if (own.length) return `Not worked out: ${own.join(', ')} is in no result.`;
      const v = calculate(filled.sum ?? '');
      if (v === null) return 'Not worked out: only numbers, + - * / and brackets.';
      so.known.addNumber(v);
      return String(v);
    }
    const tool = this.tools.for(who).find((t) => t.name === name);
    if (tool) {
      try {
        const { data, sources } = await tool.run(who, filled);
        const text = JSON.stringify(data);
        // As the model gets it: a decimal of the database is an object, and its insides are not figures.
        so.known.add(JSON.parse(text));
        // The days a period was asked for may be said, whatever came back.
        for (const v of Object.values(filled)) if (/^\d{4}-\d{2}-\d{2}$/.test(v)) so.known.add(v);
        so.sources.push(...(sources ?? []));
        return text;
      } catch (err) {
        logJson('warn', 'The assistant could not look something up', { tenantId: who.tenantId, tool: name, err: (err as Error).message });
        return 'This could not be looked up. Try narrower arguments, or say that it did not work.';
      }
    }
    if (!this.changes.for(who).some((c) => c.name === name)) return 'There is no such tool.';
    if (so.cards.length >= MOST_CARDS) return `No more than ${MOST_CARDS} changes at once.`;
    try {
      const { preview } = await this.tenancy.withTenant(who.tenantId, (tx) => this.changes.prepare(tx, who, name, filled));
      so.known.add(preview);
      so.cards.push({ kind: name, args: filled, preview });
      return `A card is shown to the person: ${JSON.stringify(preview)}. Nothing has changed until they confirm it.`;
    } catch (err) {
      if (err instanceof CannotPropose) return `No card: ${err.message}`;
      logJson('warn', 'The assistant could not prepare a change', { tenantId: who.tenantId, kind: name, err: (err as Error).message });
      return 'No card: this could not be prepared.';
    }
  }

  private async fail(who: AuthenticatedSession, messageId: string, err: unknown): Promise<void> {
    const isForThem = err instanceof PlanEndedError || err instanceof FinalError;
    if (!isForThem) {
      logJson('error', 'The assistant did not answer', { tenantId: who.tenantId, err: (err as Error).message });
      void reportError(err, { where: 'assistant', tenantId: who.tenantId });
    }
    await this.save(who, messageId, { status: 'failed', content: isForThem ? (err as Error).message : FAILED }).catch(() => undefined);
  }

  private save(who: AuthenticatedSession, id: string, data: Prisma.CopilotMessageUpdateManyMutationInput): Promise<unknown> {
    return this.tenancy.withTenant(who.tenantId, (tx) => tx.copilotMessage.updateMany({ where: { id, status: 'working' }, data }));
  }

  private isWorking(who: AuthenticatedSession, id: string): Promise<boolean> {
    return this.tenancy.withTenant(who.tenantId, async (tx) => (await tx.copilotMessage.count({ where: { id, status: 'working' } })) > 0);
  }

  /** "This quote" means the one on the screen. */
  private async pageInWords(tx: TenantTx, who: AuthenticatedSession, page: string | undefined): Promise<string | null> {
    const [, kind, id] = page?.match(/^\/(rfq|quote|customers)\/([0-9a-f-]{36})(?:\/|$)/i) ?? [];
    if (!kind || !id) return null;
    if (kind === 'customers') {
      const c = await tx.customer.findUnique({ where: { id }, select: { name: true } });
      return c ? `the customer ${c.name}` : null;
    }
    const q = await tx.quotation.findFirst({ where: kind === 'rfq' ? { rfq_id: id } : { id }, select: { id: true, quote_number: true } });
    if (!q || (await assertVisible(tx, who, 'quotation', q.id).then(() => false, () => true))) return null;
    return `quote ${q.quote_number}`;
  }

  /** Everyone has their own conversations. A colleague's reads as not there. */
  private async own(tx: TenantTx, who: AuthenticatedSession, id: string): Promise<void> {
    if (!(await tx.copilotConversation.count({ where: { id, user_id: who.userId } }))) throw new AppError('NOT_FOUND', 'Conversation not found', HttpStatus.NOT_FOUND);
  }

  async conversations(who: AuthenticatedSession) {
    return this.tenancy.withTenant(who.tenantId, (tx) =>
      tx.copilotConversation.findMany({ where: { user_id: who.userId }, select: { id: true, title: true, updated_at: true }, orderBy: { updated_at: 'desc' }, take: 25 }),
    );
  }

  async conversation(who: AuthenticatedSession, id: string) {
    return this.tenancy.withTenant(who.tenantId, async (tx) => {
      await this.own(tx, who, id);
      const messages = await tx.copilotMessage.findMany({ where: { conversation_id: id }, orderBy: { created_at: 'desc' }, take: 100, include: { actions: { orderBy: { created_at: 'asc' } } } });
      return messages.reverse().map((m) => {
        const isLost = m.status === 'working' && Date.now() - m.created_at.getTime() > GIVEN_UP_MS;
        const kept = (m.tool_calls ?? {}) as unknown as Partial<Kept>;
        return {
          id: m.id, from: m.role === 'user' ? 'person' : 'assistant', text: isLost ? FAILED : m.content, status: isLost ? 'failed' : m.status,
          looked: kept.looked ?? [], sources: kept.sources ?? [], unchecked: kept.unchecked ?? [], next: kept.next ?? [],
          cards: m.actions.map((a) => ({ id: a.id, preview: a.preview as unknown as Preview, status: a.status })),
        };
      });
    });
  }

  async forget(who: AuthenticatedSession, id: string): Promise<void> {
    await this.tenancy.withTenant(who.tenantId, async (tx) => {
      await this.own(tx, who, id);
      await tx.copilotConversation.delete({ where: { id } });
    });
  }

  /** Runs, drops or takes back a proposed change. The row is claimed first, so a double click runs it once. */
  async settle(who: AuthenticatedSession, id: string, as: 'done' | 'dismissed' | 'undone'): Promise<void> {
    await this.tenancy.withTenant(who.tenantId, async (tx) => {
      const { count } = await tx.assistantAction.updateMany({ where: { id, user_id: who.userId, status: as === 'undone' ? 'done' : 'waiting' }, data: { status: as, settled_at: new Date() } });
      const action = await tx.assistantAction.findFirst({ where: { id, user_id: who.userId } });
      if (!action) throw new AppError('NOT_FOUND', 'This is not there any more', HttpStatus.NOT_FOUND);
      if (!count) throw new AppError('INVALID_TRANSITION', 'This was decided already', HttpStatus.CONFLICT);
      if (as === 'dismissed') return;
      const preview = action.preview as unknown as Preview;
      if (as === 'done') {
        const undo = await this.changes.confirm(tx, who, action.kind, action.params as Args, preview);
        await tx.assistantAction.update({ where: { id }, data: { undo: undo as unknown as Prisma.InputJsonObject } });
      } else await this.changes.undo(tx, who, action.kind, action.undo as unknown as Undo);
      await this.audit.log(tx, {
        tenantId: who.tenantId, actorType: 'user', actorId: who.userId, action: as === 'done' ? 'assistant.confirmed' : 'assistant.undone', entity: 'assistant_action', entityId: id, after: preview,
      });
    });
  }
}

const FAILED = 'I could not finish this. Ask again.';
const CALCULATE = { name: 'calculate', about: 'Works out a sum from numbers in the results. Use it for every total, difference, average or percentage that is not in a result.', args: { sum: 'like (1200.50 - 900) / 900 * 100' } };

/** The records an answer names, or else the page it rests on. */
function named(sources: Source[], answer: string): Source[] {
  const text = answer.toLowerCase();
  const unique = [...new Map(sources.map((s) => [s.to + s.label, s])).values()];
  const inText = unique.filter((s) => /\/.+\/|\/catalog/.test(s.to) && text.includes(s.label.toLowerCase()));
  const pages = unique.filter((s) => ['/exceptions', '/reports'].includes(s.to));
  return [...new Map([...inText, ...pages].map((s) => [s.to, s])).values()].slice(0, 8);
}
