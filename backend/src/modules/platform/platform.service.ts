import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import pg from 'pg';
import { getConfig } from '../../common/config.js';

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

@Injectable()
export class PlatformService implements OnModuleInit, OnModuleDestroy {
  private pool: pg.Pool;
  private prisma: PrismaClient;

  constructor() {
    const cfg = getConfig();
    this.pool = new pg.Pool({
      connectionString: cfg.DATABASE_URL,
      max: 20,
    });
    const adapter = new PrismaPg(this.pool);
    this.prisma = new PrismaClient({ adapter });
  }

  async onModuleInit(): Promise<void> {
    await this.prisma.$connect();
  }

  async onModuleDestroy(): Promise<void> {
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

  async resolveIntake(address: string): Promise<{ tenant_id: string; mailbox_id: string } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string; mailbox_id: string }>>`
      SELECT tenant_id, mailbox_id FROM platform.resolve_intake(${address})
    `;
    return rows[0] ?? null;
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
  async listSignIns(tenantId: string): Promise<Array<{ user_id: string; has_password: boolean; two_step: boolean; link_expires_at: Date | null }>> {
    return this.prisma.$queryRaw`
      SELECT user_id, has_password, two_step, link_expires_at FROM platform.list_sign_ins(${tenantId}::uuid)
    `;
  }

  /** False when they have chosen a password, and so have joined. */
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
}

