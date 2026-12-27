import { HttpStatus, Injectable } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { decryptAesGcm, encryptAesGcm, sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { FREE_MAIL_DOMAINS } from '../customers/free-mail.js';
import { lastDayOver, mintBuyerLink } from '../quotations/buyer-link.js';
import { QuotationsService } from '../quotations/quotations.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { buildMime } from './mime.js';
import {
  exchangeCode,
  isConfigured,
  PROVIDERS,
  type ProviderId,
  ReconnectNeeded,
  redirectUri,
  refreshTokens,
  type Tokens,
} from './providers.js';

/** Stands for the buyer's private link, which is only made when the email really goes. */
export const LINK_PLACEHOLDER = '{link}';
const STATE_MINUTES = 15;
/** A send still marked as going after this long was interrupted. */
const SEND_MINUTES = 2;
const UNCONFIRMED = 'We could not confirm that this email went. Look in your Sent folder before sending it again.';

export interface SendRequest {
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
  followupId?: string;
}

const conflict = (message: string) => new AppError('INVALID_TRANSITION', message, HttpStatus.CONFLICT);

/**
 * Prices go back to whoever asked. An address written in the message is only used when it is at the
 * same company, or when a colleague passed the request on and the sender is not the buyer.
 */
export function replyTo(sender: string, written: string | null, senderIsColleague: boolean): string {
  const domain = (a: string) => a.split('@')[1]?.toLowerCase();
  if (!sender || senderIsColleague) return written ?? '';
  return written && domain(written) === domain(sender) && !FREE_MAIL_DOMAINS.has(domain(sender)!) ? written : sender;
}

@Injectable()
export class MailService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly quotes: QuotationsService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  async status(session: AuthenticatedSession) {
    const account = await this.tenancy.withTenant(session.tenantId, (tx) =>
      tx.mailAccount.findUnique({
        where: { tenant_id_user_id: { tenant_id: session.tenantId, user_id: session.userId } },
        select: { provider: true, address: true, status: true },
      }),
    );
    return {
      providers: (Object.keys(PROVIDERS) as ProviderId[]).map((id) => ({ id, label: PROVIDERS[id].label, configured: isConfigured(id) })),
      account,
    };
  }

  connectUrl(session: AuthenticatedSession, provider: ProviderId): { url: string } {
    if (!isConfigured(provider)) throw conflict(`${PROVIDERS[provider].label} has not been set up on this server yet`);
    const p = PROVIDERS[provider];
    // Sealed, so it cannot be made or altered by anyone else, and only the person who asked can use it.
    const state = encryptAesGcm(
      JSON.stringify({ t: session.tenantId, u: session.userId, p: provider, exp: Date.now() + STATE_MINUTES * 60_000 }),
      getConfig().TOKEN_ENCRYPTION_KEY,
    ).toString('base64url');
    const query = new URLSearchParams({
      client_id: p.client().id,
      redirect_uri: redirectUri(),
      response_type: 'code',
      scope: p.scope,
      state,
      ...p.extra,
    });
    return { url: `${p.authorizeUrl}?${query.toString()}` };
  }

  async connect(session: AuthenticatedSession, code: string, state: string) {
    const expired = new AppError('VALIDATION_FAILED', 'That sign-in has expired. Start again from Settings.', HttpStatus.BAD_REQUEST);
    let claims: { t: string; u: string; p: ProviderId; exp: number };
    try {
      claims = JSON.parse(decryptAesGcm(Buffer.from(state, 'base64url'), getConfig().TOKEN_ENCRYPTION_KEY)) as typeof claims;
    } catch {
      throw expired;
    }
    if (claims.t !== session.tenantId || claims.u !== session.userId || claims.exp < Date.now()) throw expired;

    const { tokens, address } = await exchangeCode(claims.p, code).catch(() => {
      throw new AppError('VALIDATION_FAILED', `${PROVIDERS[claims.p].label} did not accept the sign-in. Try again.`, HttpStatus.BAD_REQUEST);
    });
    const data = { provider: claims.p, address, tokens_enc: this.seal(tokens), status: 'connected', updated_at: new Date() };
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const account = await tx.mailAccount.upsert({
        where: { tenant_id_user_id: { tenant_id: session.tenantId, user_id: session.userId } },
        create: { tenant_id: session.tenantId, user_id: session.userId, ...data },
        update: data,
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'mail.connected',
        entity: 'mail_account',
        entityId: account.id,
        after: { provider: claims.p, address },
      });
    });
    return this.status(session);
  }

  async disconnect(session: AuthenticatedSession) {
    await this.tenancy.withTenant(session.tenantId, (tx) => tx.mailAccount.deleteMany({ where: { user_id: session.userId } }));
    return this.status(session);
  }

  /** What the email will say, for the rep to read and change before it goes. */
  async draft(session: AuthenticatedSession, quotationId: string) {
    const [{ quotation, version }, reply] = await Promise.all([
      this.quotes.getFullQuote(session.tenantId, quotationId),
      this.quotes.buildReplyText(session.tenantId, quotationId),
    ]);
    const header = (version.header ?? {}) as Record<string, string | null>;
    const { sender, isColleague } = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = quotation.rfq_id
        ? await tx.rfq.findUnique({ where: { id: quotation.rfq_id }, select: { message: { select: { sender_address: true } } } })
        : null;
      const address = rfq?.message.sender_address.includes('@') ? rfq.message.sender_address : '';
      const same = { equals: address, mode: 'insensitive' as const };
      const colleague =
        address && ((await tx.user.findFirst({ where: { email: same } })) ?? (await tx.mailbox.findFirst({ where: { display_address: same } })));
      return { sender: address, isColleague: Boolean(colleague) };
    });
    const to = replyTo(sender, header.contactEmail ?? null, isColleague);
    return { to, subject: reply.subject, body: `${reply.text}\n\nYou can also see and accept the quote online: ${LINK_PLACEHOLDER}` };
  }

  /**
   * Sends from the rep's own mailbox, with the quote as a PDF. A quote that was only approved becomes sent.
   * The same key never sends twice.
   */
  async sendQuote(session: AuthenticatedSession, quotationId: string, req: SendRequest) {
    const { tenantId, userId } = session;
    const prepared = await this.tenancy.withTenant(tenantId, async (tx) => {
      const account = await tx.mailAccount.findUnique({ where: { tenant_id_user_id: { tenant_id: tenantId, user_id: userId } } });
      if (!account || account.status !== 'connected') throw conflict('Connect your email under Your account first');
      const quote = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!quote) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      if (quote.status !== 'approved' && quote.status !== 'sent') throw conflict('Approve the quote before sending it');

      if (!req.followupId) {
        const version = await tx.quoteVersion.findFirst({ where: { quotation_id: quotationId, version: quote.current_version }, select: { header: true } });
        // The buyer could open it and not accept it.
        if (lastDayOver((version?.header as { validUntil?: string } | null)?.validUntil)) {
          throw conflict('This quote has expired. Create a new version, which gets a new date, and send that.');
        }
      }

      const earlier = await tx.sentEmail.findUnique({
        where: { tenant_id_idempotency_key: { tenant_id: tenantId, idempotency_key: req.idempotencyKey } },
      });
      if (earlier?.status === 'sent') return { done: earlier.id } as const;
      if (earlier?.status === 'sending' && Date.now() - earlier.created_at.getTime() < SEND_MINUTES * 60_000) {
        throw conflict('This email is already being sent');
      }
      // Only a send that certainly did not leave is tried again under the same key.
      if (earlier && earlier.status !== 'failed') throw conflict(UNCONFIRMED);

      const record = {
        quotation_id: quotationId,
        version: quote.current_version,
        followup_id: req.followupId ?? null,
        user_id: userId,
        to_address: req.to,
        subject: req.subject,
        status: 'sending',
        error: null,
      };
      // A second request at the same moment fails here: on the unique key, or on claiming the failed row.
      if (earlier) {
        const claimed = await tx.sentEmail.updateMany({ where: { id: earlier.id, status: 'failed' }, data: { ...record, created_at: new Date() } });
        if (claimed.count !== 1) throw conflict('This email is already being sent');
      }
      const email = earlier ?? (await tx.sentEmail.create({ data: { tenant_id: tenantId, idempotency_key: req.idempotencyKey, ...record } }));

      const link = req.body.includes(LINK_PLACEHOLDER) ? await mintBuyerLink(tx, tenantId, quotationId, quote.current_version) : null;
      return { email, account, quote, link } as const;
    });
    if ('done' in prepared) return { id: prepared.done, status: 'sent' };
    const { email, account, quote, link } = prepared;
    const provider = account.provider as ProviderId;
    // Set once the provider may have the message: from then on a failure does not prove it was not sent.
    let handedOver = false;

    try {
      let body = req.body;
      if (link) {
        await this.platform.getPrismaClient().$executeRaw`
          SELECT platform.register_buyer_link(${sha256Hex(link.token)}, ${tenantId}::uuid, ${link.id}::uuid, ${link.expiresAt})`;
        body = body.replaceAll(LINK_PLACEHOLDER, `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/q/${link.token}`);
      }
      const pdf = await this.quotes.renderPdf(tenantId, quotationId, quote.current_version);
      const mime = buildMime({
        to: req.to,
        subject: req.subject,
        text: body,
        attachment: {
          filename: `${quote.quote_number}.pdf`,
          contentType: 'application/pdf',
          content: await this.storage.getObjectBuffer(pdf.pdfKey),
        },
      });
      const token = await this.accessToken(tenantId, account.id, provider, account.tokens_enc);
      handedOver = true;
      const res = await PROVIDERS[provider].send(token, mime);
      // A refusal is certain; a server error or a timeout is not.
      if (res.status < 500 && !res.ok) handedOver = false;
      if (res.status === 401) throw new ReconnectNeeded('The mailbox refused the sign-in');
      if (!res.ok) throw new Error(`${PROVIDERS[provider].label} did not take the email (${res.status})`);
    } catch (err) {
      const reconnect = err instanceof ReconnectNeeded;
      await this.tenancy.withTenant(tenantId, async (tx) => {
        await tx.sentEmail.update({
          where: { id: email.id },
          data: { status: handedOver ? 'unconfirmed' : 'failed', error: String((err as Error).message).slice(0, 500) },
        });
        if (reconnect) await tx.mailAccount.update({ where: { id: account.id }, data: { status: 'reconnect' } });
      });
      if (err instanceof AppError) throw err;
      if (handedOver) throw conflict(UNCONFIRMED);
      throw conflict(
        reconnect
          ? 'Your email connection has ended. Connect it again under Your account.'
          : 'The email was not sent. Try again, or copy the reply and send it yourself.',
      );
    }

    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.sentEmail.update({ where: { id: email.id }, data: { status: 'sent' } });
      if (req.followupId) {
        await tx.followup.updateMany({
          where: { id: req.followupId, quotation_id: quotationId, status: 'drafted' },
          data: { status: 'sent', sent_at: new Date(), updated_at: new Date() },
        });
      }
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'quote.emailed',
        entity: 'quotation',
        entityId: quotationId,
        after: { to: req.to, subject: req.subject },
      });
    });
    const current = await this.tenancy.withTenant(tenantId, (tx) => tx.quotation.findUnique({ where: { id: quotationId } }));
    if (current?.status === 'approved') await this.quotes.markSent(tenantId, quotationId, userId);
    return { id: email.id, status: 'sent' };
  }

  private seal(tokens: Tokens): Uint8Array<ArrayBuffer> {
    return new Uint8Array(encryptAesGcm(JSON.stringify(tokens), getConfig().TOKEN_ENCRYPTION_KEY));
  }

  private async accessToken(tenantId: string, accountId: string, provider: ProviderId, blob: Uint8Array): Promise<string> {
    const cfg = getConfig();
    let tokens = JSON.parse(decryptAesGcm(blob, cfg.TOKEN_ENCRYPTION_KEY, cfg.TOKEN_ENCRYPTION_KEY_PREVIOUS)) as Tokens;
    if (tokens.expiresAt < Date.now() + 60_000) {
      tokens = await refreshTokens(provider, tokens);
      await this.tenancy.withTenant(tenantId, (tx) =>
        tx.mailAccount.update({ where: { id: accountId }, data: { tokens_enc: this.seal(tokens), updated_at: new Date() } }),
      );
    }
    return tokens.accessToken;
  }
}
