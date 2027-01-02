import { PACK_IDS } from '@cd/vertical-packs';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Ip, Param, ParseUUIDPipe, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { PAST_QUOTES, PLAN_IDS } from '@cd/contracts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { Public } from '../auth/auth.guard.js';
import { PlatformService } from '../platform/platform.service.js';
import { OPERATOR_SESSION_HOURS, type Operator, OperatorAuthService } from './operator-auth.service.js';
import { CurrentOperator, OPERATOR_COOKIE, OperatorGuard } from './operator.guard.js';
import { OperatorService } from './operator.service.js';

const LoginSchema = z.object({ email: z.string().max(254), password: z.string().min(1).max(200), code: z.string().regex(/^\d{6}$/) });
const text = (max: number) => z.string().trim().min(1).max(max);
const email = z.string().trim().max(254).refine((v) => z.email().safeParse(v).success, 'Check the email address');
/** The whole of that day still counts. */
const day = z.iso.date().transform((d) => new Date(`${d}T23:59:59.000Z`));
const money = z.number().min(0).max(1_000_000).multipleOf(0.01);
const PlanSchema = z.object({
  plan: z.enum(PLAN_IDS),
  monthlyPrice: money.nullable(),
  included: z.number().int().min(1).max(1_000_000),
  endsAt: day.nullable(),
  cancelled: z.boolean(),
  billingCustomer: z.string().trim().refine((v) => /^cus_\w{1,100}$/.test(v), 'A Stripe customer number starts with cus_').nullable(),
  readingFactor: z.number().int().min(1).max(20),
});
const NewWorkspaceSchema = z.object({
  name: text(150),
  adminName: text(150),
  adminEmail: email,
  buyerAddress: email.optional(),
  plan: z.enum(PLAN_IDS),
  pack: z.enum(PACK_IDS).optional(),
  timezone: z.string().max(60).optional(),
  pilotRequestId: z.uuid().optional(),
});
const NameSchema = z.object({ name: z.string().max(200) });
const PersonSchema = z.object({ userId: z.uuid() });
const PastQuotesSchema = z.object({ lines: z.number().int().min(PAST_QUOTES.included).max(PAST_QUOTES.setup.lines) });
const PaidSchema = z.object({ until: day });
const NoteSchema = z.object({ note: z.string().max(5000) });
const PilotStatusSchema = z.object({ status: z.enum(['new', 'talking', 'customer', 'closed']) });
const Id = () => Param('id', ParseUUIDPipe);

const cookieOptions = () => ({ httpOnly: true, secure: getConfig().APP_BASE_URL.startsWith('https://'), sameSite: 'strict' as const, path: '/v1/operator' });

/** The door to the super admin panel. The only part of it that is open. */
@Public()
@Controller('v1/operator')
export class OperatorLoginController {
  constructor(private readonly auth: OperatorAuthService) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body(new ZodValidationPipe(LoginSchema)) body: z.infer<typeof LoginSchema>, @Ip() ip: string, @Res({ passthrough: true }) res: Response) {
    const { token, operator } = await this.auth.login({ ...body, ip: ip || null });
    res.cookie(OPERATOR_COOKIE, token, { ...cookieOptions(), maxAge: OPERATOR_SESSION_HOURS * 3_600_000 });
    return operator;
  }
}

/** The super admin panel. "Public" here only means that a customer's sign-in is not what opens it: OperatorGuard is. */
@Public()
@UseGuards(OperatorGuard)
@Controller('v1/operator')
export class OperatorController {
  constructor(
    private readonly operators: OperatorService,
    private readonly auth: OperatorAuthService,
    private readonly platform: PlatformService,
  ) {}

  @Get('me')
  me(@CurrentOperator() operator: Operator) {
    return operator;
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout((req.cookies as Record<string, string>)[OPERATOR_COOKIE]!);
    res.clearCookie(OPERATOR_COOKIE, cookieOptions());
    return { ok: true };
  }

  @Get('overview')
  overview() {
    return this.operators.overview();
  }

  @Get('system')
  system() {
    return this.operators.system();
  }

  @Get('log')
  async log() {
    return { items: await this.platform.listOperatorEvents(null) };
  }

  @Get('pilot-requests')
  async pilotRequests() {
    return { items: await this.platform.listPilotRequests() };
  }

  @Patch('pilot-requests/:id')
  async setPilotRequest(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(PilotStatusSchema)) body: z.infer<typeof PilotStatusSchema>) {
    if (!(await this.platform.updatePilotRequest(id, body.status))) throw notThere();
    await this.platform.logOperatorEvent({ operatorId: by.id, action: 'pilot_request.changed', detail: { id, status: body.status } });
    return { ok: true };
  }

  /** Somebody asked us to forget them. */
  @Delete('pilot-requests/:id')
  async deletePilotRequest(@CurrentOperator() by: Operator, @Id() id: string) {
    if (!(await this.platform.deletePilotRequest(id))) throw notThere();
    // Without the name: they asked to be forgotten.
    await this.platform.logOperatorEvent({ operatorId: by.id, action: 'pilot_request.deleted', detail: { id } });
    return { ok: true };
  }

  @Post('workspaces')
  create(@CurrentOperator() by: Operator, @Body(new ZodValidationPipe(NewWorkspaceSchema)) body: z.infer<typeof NewWorkspaceSchema>) {
    return this.operators.create(by, body);
  }

  @Get('workspaces/:id')
  workspace(@Id() id: string) {
    return this.operators.workspace(id);
  }

  @Patch('workspaces/:id/plan')
  async setPlan(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(PlanSchema)) body: z.infer<typeof PlanSchema>) {
    await this.operators.setPlan(by, id, body);
    return { ok: true };
  }

  @Post('workspaces/:id/paid')
  @HttpCode(200)
  async paid(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(PaidSchema)) body: z.infer<typeof PaidSchema>) {
    await this.operators.markPaid(by, id, body.until);
    return { ok: true };
  }

  @Patch('workspaces/:id/past-quotes')
  async pastQuotes(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(PastQuotesSchema)) body: z.infer<typeof PastQuotesSchema>) {
    await this.operators.allowPastQuotes(by, id, body.lines);
    return { ok: true };
  }

  @Patch('workspaces/:id/note')
  async note(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(NoteSchema)) body: z.infer<typeof NoteSchema>) {
    await this.operators.setNote(by, id, body.note);
    return { ok: true };
  }

  @Post('workspaces/:id/suspend')
  @HttpCode(200)
  async suspend(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(NameSchema)) body: z.infer<typeof NameSchema>) {
    await this.operators.suspend(by, id, body.name);
    return { ok: true };
  }

  @Post('workspaces/:id/resume')
  @HttpCode(200)
  async resume(@CurrentOperator() by: Operator, @Id() id: string) {
    await this.operators.resume(by, id);
    return { ok: true };
  }

  @Post('workspaces/:id/sign-in-link')
  @HttpCode(200)
  signInLink(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(PersonSchema)) body: z.infer<typeof PersonSchema>) {
    return this.operators.sendSignInLink(by, id, body.userId);
  }

  @Post('workspaces/:id/codes-off')
  @HttpCode(200)
  async codesOff(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(PersonSchema)) body: z.infer<typeof PersonSchema>) {
    await this.operators.turnCodesOff(by, id, body.userId);
    return { ok: true };
  }

  @Post('workspaces/:id/retry-failed')
  @HttpCode(200)
  retryFailed(@CurrentOperator() by: Operator, @Id() id: string) {
    return this.operators.retryFailed(by, id);
  }

  @Post('workspaces/:id/deletion')
  @HttpCode(200)
  requestDeletion(@CurrentOperator() by: Operator, @Id() id: string, @Body(new ZodValidationPipe(NameSchema)) body: z.infer<typeof NameSchema>) {
    return this.operators.requestDeletion(by, id, body.name);
  }

  @Delete('workspaces/:id/deletion')
  async cancelDeletion(@CurrentOperator() by: Operator, @Id() id: string) {
    await this.operators.cancelDeletion(by, id);
    return { ok: true };
  }
}

const notThere = () => new AppError('NOT_FOUND', 'That request is not there any more', HttpStatus.NOT_FOUND);
