import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { CreateUserRequestSchema, UserRoleSchema } from '@cd/contracts';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AfterPlanEnded, CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PeopleService } from './people.service.js';

const InviteSchema = z.object({
  role: UserRoleSchema,
  people: z
    .array(z.object({ email: z.string().trim().email().max(254), name: z.string().trim().max(200).optional() }))
    .min(1)
    .max(50),
});
const ConfirmSchema = z.object({ password: z.string().min(1).max(200) });
const HandOverSchema = z.object({ to: z.string().uuid().nullable() });
const PatchUserSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  role: UserRoleSchema.optional(),
  status: z.enum(['active', 'disabled']).optional(),
  /** Who gets the open work of someone who stops quoting. Left out, it belongs to nobody and every rep sees it. */
  handOverTo: z.string().uuid().nullable().optional(),
});

/** Who works in this workspace. All of it is for admins. */
@Controller('v1/users')
@RequirePermission('admin:users')
export class PeopleController {
  constructor(private readonly people: PeopleService) {}

  @Get()
  async list(@CurrentSession() session: AuthenticatedSession) {
    return { items: await this.people.list(session.tenantId) };
  }

  @Post()
  add(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(CreateUserRequestSchema)) body: z.infer<typeof CreateUserRequestSchema>) {
    return this.people.add(session, body);
  }

  @Post('invite')
  async invite(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(InviteSchema)) body: z.infer<typeof InviteSchema>) {
    return { items: await this.people.inviteMany(session, body.role, body.people) };
  }

  @Post(':id/invite')
  inviteAgain(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.people.inviteAgain(session, id);
  }

  // From here on also after the plan ended: people still sign in, and whoever left must not keep their way in.

  @AfterPlanEnded()
  @Delete(':id')
  async withdraw(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    await this.people.withdraw(session, id);
    return { ok: true };
  }

  @AfterPlanEnded()
  @Post(':id/hand-over')
  handOver(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(HandOverSchema)) body: z.infer<typeof HandOverSchema>,
  ) {
    return this.people.handOver(session, id, body.to);
  }

  @AfterPlanEnded()
  @Post(':id/password-link')
  passwordLink(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.people.passwordLink(session, id);
  }

  @AfterPlanEnded()
  @Post(':id/two-step/reset')
  async resetTwoStep(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(ConfirmSchema)) body: z.infer<typeof ConfirmSchema>,
  ) {
    await this.people.resetTwoStep(session, id, body.password);
    return { ok: true };
  }

  @AfterPlanEnded()
  @Patch(':id')
  change(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(PatchUserSchema)) body: z.infer<typeof PatchUserSchema>,
  ) {
    return this.people.change(session, id, body);
  }
}
