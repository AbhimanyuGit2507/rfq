import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import pg from 'pg';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';

export interface PlatformLoginRecord {
  user_id: string;
  tenant_id: string;
  password_hash: string | null;
  mfa_enabled: boolean;
  mfa_secret_enc: Buffer | null;
  disabled: boolean;
  locked_until: Date | null;
}

export interface PlatformSessionRecord {
  user_id: string;
  tenant_id: string;
  expires_at: Date;
  last_seen_at: Date;
  revoked_at: Date | null;
}

export interface PlatformWorkspace {
  id: string;
  slug: string;
  name: string;
  status: string;
  created_at: Date;
  delete_after: Date | null;
  operator_note: string;
}

export interface OperatorEvent {
  id: string;
  at: Date;
  action: string;
  detail: object;
  by: string | null;
  workspaceId: string | null;
  workspace: string | null;
}

export interface PilotRequestRow {
  id: string;
  createdAt: Date;
  name: string;
  company: string;
  email: string;
  erp: string;
  note: string;
  status: string;
  workspaceId: string | null;
}

@Injectable()
export class PlatformService implements OnModuleInit, OnApplicationShutdown {
  private pool: pg.Pool;
  private prisma: PrismaClient;

  constructor() {
    const cfg = getConfig();
    this.pool = new pg.Pool({
      connectionString: cfg.DATABASE_URL,
      max: 20,
    });
    // Prisma listens only while it is connected. An error that nobody listens for would end the process, also
    // while the last connections are closing. The pool replaces a lost connection by itself.
    this.pool.on('error', (err) => logJson('warn', 'Database connection lost', { err: err.message }));
    const adapter = new PrismaPg(this.pool);
    this.prisma = new PrismaClient({ adapter });
  }

  async onModuleInit(): Promise<void> {
    await this.prisma.$connect();
  }

  /** The last step of stopping: jobs and open requests still need the database before it (see StopWorkers). */
  async onApplicationShutdown(): Promise<void> {
    await this.prisma.$disconnect();
    await this.pool.end();
  }

  /** Only for TenancyService.withTenant; tenant modules must not call this directly (§7.2). */
  getPrismaClient(): PrismaClient {
    return this.prisma;
  }

  getPgPool(): pg.Pool {
    return this.pool;
  }

  async lookupLogin(email: string): Promise<PlatformLoginRecord | null> {
    const rows = await this.prisma.$queryRaw<PlatformLoginRecord[]>`
      SELECT user_id, tenant_id, password_hash, mfa_enabled, mfa_secret_enc, disabled, locked_until
      FROM platform.lookup_login(${email})
    `;
    return rows[0] ?? null;
  }

  async resolveIntake(address: string): Promise<{ tenant_id: string; mailbox_id: string; paused: boolean } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string; mailbox_id: string; paused: boolean }>>`
      SELECT tenant_id, mailbox_id, paused FROM platform.find_intake(${address})
    `;
    return rows[0] ?? null;
  }

  /** Whether somebody signs in with this address, in a paused workspace too. */
  async emailTaken(email: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ taken: boolean }>>`SELECT platform.email_taken(${email}) AS taken`;
    return rows[0]!.taken;
  }

  /** Short names in use, of paused and closing workspaces too. */
  async slugTaken(slug: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ taken: boolean }>>`SELECT EXISTS (SELECT 1 FROM platform.tenants WHERE slug = ${slug}) AS taken`;
    return rows[0]!.taken;
  }

  async resolveExternal(provider: string, key: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string | null }>>`
      SELECT platform.resolve_external(${provider}, ${key}) AS tenant_id
    `;
    return rows[0]?.tenant_id ?? null;
  }

  async createTenant(params: {
    id: string;
    slug: string;
    name: string;
    status?: string;
    plan?: string;
    regionPack?: string;
  }): Promise<string> {
    await this.prisma.$executeRaw`
      SELECT platform.create_tenant(
        ${params.id}::uuid,
        ${params.slug},
        ${params.name},
        ${params.status ?? 'pilot'},
        ${params.plan ?? 'pilot'},
        ${params.regionPack ?? 'us'}
      )
    `;
    return params.id;
  }

  async createIdentity(userId: string, tenantId: string, email: string, passwordHash: string | null): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.create_identity(${userId}::uuid, ${tenantId}::uuid, ${email}, ${passwordHash})
    `;
  }

  async recordLoginFailure(email: string): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.record_login_failure(${email})
    `;
  }

  async resetLoginFailures(userId: string): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.reset_login_failures(${userId}::uuid)
    `;
  }

  /** Replaces any earlier link. False when the person has no usable sign-in in this workspace. */
  async issuePasswordLink(p: { tokenHash: Buffer; userId: string; tenantId: string; createdBy: string; expiresAt: Date }): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
      SELECT platform.issue_password_link(${p.tokenHash}, ${p.userId}::uuid, ${p.tenantId}::uuid, ${p.createdBy}::uuid, ${p.expiresAt}) AS ok
    `;
    return rows[0]?.ok ?? false;
  }

  async findPasswordLink(tokenHash: Buffer): Promise<{ user_id: string; tenant_id: string; email: string; tenant_name: string } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ user_id: string; tenant_id: string; email: string; tenant_name: string }>>`
      SELECT user_id, tenant_id, email, tenant_name FROM platform.find_password_link(${tokenHash})
    `;
    return rows[0] ?? null;
  }

  /** Uses the link up, saves the password and ends the person's open sessions. */
  async usePasswordLink(tokenHash: Buffer, passwordHash: string): Promise<{ user_id: string; tenant_id: string } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ user_id: string; tenant_id: string }>>`
      SELECT user_id, tenant_id FROM platform.use_password_link(${tokenHash}, ${passwordHash})
    `;
    return rows[0] ?? null;
  }

  /** The address here of whoever connected this account, for looking them up as after a password. */
  async findLinkedSignIn(provider: string, subject: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ email: string | null }>>`SELECT platform.find_linked_sign_in(${provider}, ${subject}) AS email`;
    return rows[0]?.email ?? null;
  }

  /** False when the account is somebody else's, or this person has another one of the same provider. */
  async linkSignIn(userId: string, provider: string, subject: string, email: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT platform.link_sign_in(${userId}::uuid, ${provider}, ${subject}, ${email}) AS ok`;
    return rows[0]?.ok ?? false;
  }

  /** False when it is the only way in that this person has. */
  async unlinkSignIn(userId: string, provider: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT platform.unlink_sign_in(${userId}::uuid, ${provider}) AS ok`;
    return rows[0]?.ok ?? false;
  }

  async listLinkedSignIns(userId: string): Promise<Array<{ provider: string; email: string }>> {
    return this.prisma.$queryRaw<Array<{ provider: string; email: string }>>`SELECT provider, email FROM platform.list_linked_sign_ins(${userId}::uuid)`;
  }

  /** Uses an invitation up with an account instead of a password. */
  async joinWithSignIn(tokenHash: Buffer, a: { provider: string; subject: string; email: string }): Promise<{ user_id: string; tenant_id: string } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ user_id: string; tenant_id: string }>>`
      SELECT user_id, tenant_id FROM platform.join_with_sign_in(${tokenHash}, ${a.provider}, ${a.subject}, ${a.email})
    `;
    return rows[0] ?? null;
  }

  async getWorkspace(tenantId: string): Promise<{ name: string; delete_after: Date | null } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ name: string; delete_after: Date | null }>>`
      SELECT name, delete_after FROM platform.tenants WHERE id = ${tenantId}::uuid
    `;
    return rows[0] ?? null;
  }

  async scheduleDeletion(tenantId: string, userId: string, deleteAfter: Date): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
      SELECT platform.schedule_tenant_deletion(${tenantId}::uuid, ${userId}::uuid, ${deleteAfter}) AS ok
    `;
    return rows[0]?.ok ?? false;
  }

  async cancelDeletion(tenantId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
      SELECT platform.cancel_tenant_deletion(${tenantId}::uuid) AS ok
    `;
    return rows[0]?.ok ?? false;
  }

  /** Closes workspaces whose waiting time is over and returns those whose data can now be removed. */
  async advanceDeletions(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT platform.advance_tenant_deletions() AS id`;
    return rows.map((r) => r.id);
  }

  /** Removes every row of a workspace. The database refuses when it is not due. */
  async removeTenantRows(tenantId: string): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT public.delete_tenant_rows(${tenantId}::uuid)`;
        await tx.$executeRaw`SELECT platform.finish_tenant_deletion(${tenantId}::uuid)`;
      },
      { timeout: 30 * 60_000, maxWait: 10_000 },
    );
  }

  async setMfaSecret(userId: string, encryptedSecret: Buffer | null): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.set_mfa_secret(${userId}::uuid, ${encryptedSecret})
    `;
  }

  async setIdentityDisabled(userId: string, disabled: boolean): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.set_identity_disabled(${userId}::uuid, ${disabled})
    `;
  }

  /** How each person of a workspace signs in. */
  async listSignIns(tenantId: string): Promise<Array<{ user_id: string; has_joined: boolean; two_step: boolean; link_expires_at: Date | null }>> {
    return this.prisma.$queryRaw`
      SELECT user_id, has_joined, two_step, link_expires_at FROM platform.list_sign_ins(${tenantId}::uuid)
    `;
  }

  /** False when they have joined. */
  async withdrawInvitation(userId: string, tenantId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
      SELECT platform.withdraw_invitation(${userId}::uuid, ${tenantId}::uuid) AS ok
    `;
    return rows[0]?.ok ?? false;
  }

  async registerIntakeRoute(address: string, tenantId: string, mailboxId: string, active = true): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.register_intake_route(${address}, ${tenantId}::uuid, ${mailboxId}::uuid, ${active})
    `;
  }

  async registerExternalRoute(provider: string, key: string, tenantId: string): Promise<void> {
    await this.prisma.$executeRaw`
      SELECT platform.register_external_route(${provider}, ${key}, ${tenantId}::uuid)
    `;
  }

  async createSession(params: {
    tokenHash: Buffer;
    userId: string;
    tenantId: string;
    expiresAt: Date;
    ip?: string | null;
    userAgent?: string | null;
  }): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO platform.sessions (token_hash, user_id, tenant_id, expires_at, ip, user_agent)
      VALUES (${params.tokenHash}, ${params.userId}::uuid, ${params.tenantId}::uuid, ${params.expiresAt}, ${params.ip ?? null}::inet, ${params.userAgent ?? null})
    `;
  }

  /** Sessions of a suspended or closing tenant are treated as absent, so access ends at once. */
  async findSession(tokenHash: Buffer): Promise<PlatformSessionRecord | null> {
    const rows = await this.prisma.$queryRaw<PlatformSessionRecord[]>`
      SELECT s.user_id, s.tenant_id, s.expires_at, s.last_seen_at, s.revoked_at
      FROM platform.sessions s
      JOIN platform.tenants t ON t.id = s.tenant_id AND t.status NOT IN ('suspended', 'deleting')
      WHERE s.token_hash = ${tokenHash}
    `;
    return rows[0] ?? null;
  }

  async touchSession(tokenHash: Buffer): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE platform.sessions SET last_seen_at = now() WHERE token_hash = ${tokenHash}
    `;
  }

  async revokeSession(tokenHash: Buffer): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE platform.sessions SET revoked_at = now() WHERE token_hash = ${tokenHash}
    `;
  }

  async listActiveTenants(): Promise<Array<{ id: string; slug: string; name: string; status: string; plan: string }>> {
    return this.prisma.$queryRaw`
      SELECT id, slug, name, status, plan
      FROM platform.tenants
      WHERE status NOT IN ('suspended', 'deleting')
    `;
  }

  /** Workspaces an operator can still do something about. */
  async listWorkspaces(): Promise<PlatformWorkspace[]> {
    return this.prisma.$queryRaw`
      SELECT id, slug, name, status, created_at, delete_after, operator_note
      FROM platform.tenants WHERE status <> 'deleting' ORDER BY name
    `;
  }

  async setTenantPlan(tenantId: string, plan: string): Promise<void> {
    await this.prisma.$executeRaw`SELECT platform.set_tenant_plan(${tenantId}::uuid, ${plan})`;
  }

  /** Suspending ends every open sign-in. False when it already was so. */
  async setTenantSuspended(tenantId: string, suspended: boolean): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT platform.set_tenant_suspended(${tenantId}::uuid, ${suspended}) AS ok`;
    return rows[0]?.ok ?? false;
  }

  async setTenantNote(tenantId: string, note: string): Promise<void> {
    await this.prisma.$executeRaw`SELECT platform.set_tenant_note(${tenantId}::uuid, ${note})`;
  }

  /** False when that customer of the payment provider already pays for another workspace. */
  async setBillingCustomer(tenantId: string, customer: string | null): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT platform.set_billing_customer(${tenantId}::uuid, ${customer}) AS ok`;
    return rows[0]?.ok ?? false;
  }

  async resolveBilling(customer: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string | null }>>`SELECT platform.resolve_billing(${customer}) AS id`;
    return rows[0]?.id ?? null;
  }

  async lookupOperator(email: string): Promise<{ id: string; name: string; password_hash: string; mfa_secret_enc: Buffer; locked: boolean } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; name: string; password_hash: string; mfa_secret_enc: Buffer; locked: boolean }>>`
      SELECT id, name, password_hash, mfa_secret_enc, locked FROM platform.lookup_operator(${email})
    `;
    return rows[0] ?? null;
  }

  async recordOperatorLogin(id: string, ok: boolean): Promise<void> {
    await this.prisma.$executeRaw`SELECT platform.record_operator_login(${id}::uuid, ${ok})`;
  }

  async saveOperator(p: { id: string; email: string; name: string; passwordHash: string; mfaSecretEnc: Buffer }): Promise<void> {
    await this.prisma.$executeRaw`SELECT platform.save_operator(${p.id}::uuid, ${p.email}, ${p.name}, ${p.passwordHash}, ${p.mfaSecretEnc})`;
  }

  /** Ends what they have open. False when there is no such operator. */
  async blockOperator(email: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT platform.block_operator(${email}) AS ok`;
    return rows[0]?.ok ?? false;
  }

  async hasOperator(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<unknown[]>`SELECT 1 FROM platform.operators WHERE disabled_at IS NULL LIMIT 1`;
    return rows.length > 0;
  }

  async createOperatorSession(tokenHash: Buffer, operatorId: string, expiresAt: Date): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO platform.operator_sessions (token_hash, operator_id, expires_at) VALUES (${tokenHash}, ${operatorId}::uuid, ${expiresAt})
    `;
  }

  /** Also moves the time they were last seen, and finds nothing once they were away too long. */
  async useOperatorSession(tokenHash: Buffer, idleMinutes: number): Promise<{ id: string; name: string; email: string } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; name: string; email: string }>>`
      UPDATE platform.operator_sessions s SET last_seen_at = now()
      FROM platform.operators o
      WHERE s.token_hash = ${tokenHash} AND o.id = s.operator_id AND o.disabled_at IS NULL
        AND s.expires_at > now() AND s.last_seen_at > now() - ${idleMinutes}::int * interval '1 minute'
      RETURNING o.id, o.name, o.email_norm AS email
    `;
    return rows[0] ?? null;
  }

  async endOperatorSession(tokenHash: Buffer): Promise<void> {
    await this.prisma.$executeRaw`DELETE FROM platform.operator_sessions WHERE token_hash = ${tokenHash}`;
  }

  async logOperatorEvent(p: { operatorId: string; action: string; tenantId?: string | null; detail?: object; ip?: string | null }): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO platform.operator_events (operator_id, action, tenant_id, detail, ip)
      VALUES (${p.operatorId}::uuid, ${p.action}, ${p.tenantId ?? null}::uuid, ${JSON.stringify(p.detail ?? {})}::jsonb, ${p.ip ?? null}::inet)
    `;
  }

  async listOperatorEvents(tenantId: string | null, limit = 200): Promise<OperatorEvent[]> {
    return this.prisma.$queryRaw`
      SELECT e.id::text AS id, e.at, e.action, e.detail, o.name AS "by", e.tenant_id::text AS "workspaceId", t.name AS workspace
      FROM platform.operator_events e
      LEFT JOIN platform.operators o ON o.id = e.operator_id
      LEFT JOIN platform.tenants t ON t.id = e.tenant_id
      WHERE ${tenantId}::uuid IS NULL OR e.tenant_id = ${tenantId}::uuid
      ORDER BY e.id DESC LIMIT ${limit}
    `;
  }

  async addPilotRequest(p: { name: string; company: string; email: string; erp: string; note: string }): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO platform.pilot_requests (name, company, email, erp, note) VALUES (${p.name}, ${p.company}, ${p.email}, ${p.erp}, ${p.note})
    `;
  }

  async listPilotRequests(): Promise<PilotRequestRow[]> {
    return this.prisma.$queryRaw`
      SELECT id, created_at AS "createdAt", name, company, email, erp, note, status, tenant_id AS "workspaceId"
      FROM platform.pilot_requests ORDER BY created_at DESC LIMIT 500
    `;
  }

  async updatePilotRequest(id: string, status: string, tenantId: string | null = null): Promise<boolean> {
    const n = await this.prisma.$executeRaw`
      UPDATE platform.pilot_requests SET status = ${status}, tenant_id = coalesce(${tenantId}::uuid, tenant_id) WHERE id = ${id}::uuid
    `;
    return n > 0;
  }

  async deletePilotRequest(id: string): Promise<boolean> {
    return (await this.prisma.$executeRaw`DELETE FROM platform.pilot_requests WHERE id = ${id}::uuid`) > 0;
  }

  /** What nobody needs any more: pilot requests after a year, as the privacy page says, and old operator sign-ins. */
  async forgetOld(): Promise<void> {
    await this.prisma.$executeRaw`DELETE FROM platform.pilot_requests WHERE created_at < now() - interval '1 year'`;
    await this.prisma.$executeRaw`
      DELETE FROM platform.update_subscribers
      WHERE (status = 'waiting' AND asked_at < now() - interval '30 days') OR (status = 'left' AND left_at < now() - interval '1 year')`;
    // Complaints stay: that person must not hear from us again.
    await this.prisma.$executeRaw`DELETE FROM platform.email_blocks WHERE reason = 'bounced' AND at < now() - interval '1 year'`;
    await this.prisma.$executeRaw`DELETE FROM platform.operator_sessions WHERE expires_at < now()`;
    await this.prisma.$executeRaw`DELETE FROM platform.unknown_mail WHERE last_at < now() - interval '30 days'`;
    await this.prisma.$executeRaw`SELECT platform.forget_old_sessions(now() - interval '30 days')`;
  }

  /** Counts mail to an address that belongs to nobody. */
  async noteUnknownMail(address: string): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO platform.unknown_mail (address_norm) VALUES (${address})
      ON CONFLICT (address_norm) DO UPDATE SET count = platform.unknown_mail.count + 1, last_at = now()`;
  }

  async listUnknownMail(): Promise<Array<{ address: string; count: number; lastAt: Date }>> {
    return this.prisma.$queryRaw`
      SELECT address_norm AS address, count, last_at AS "lastAt" FROM platform.unknown_mail
      WHERE last_at > now() - interval '7 days' ORDER BY last_at DESC LIMIT 20`;
  }

  async operatorAddresses(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ email: string }>>`SELECT email_norm AS email FROM platform.operators WHERE disabled_at IS NULL`;
    return rows.map((r) => r.email);
  }
}
