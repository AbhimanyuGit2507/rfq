import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { Public } from '../auth/auth.guard.js';
import { HealthService } from './health.service.js';

@Controller('v1/health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Public()
  @Get()
  async health() {
    try {
      return await this.healthService.check();
    } catch {
      throw new HttpException('The database or Redis does not answer', HttpStatus.SERVICE_UNAVAILABLE);
    }
  }

  /** For the uptime check. Apart from the one above, so that nothing restarts an API that works. */
  @Public()
  @Get('worker')
  async worker() {
    if (!(await this.healthService.workerRuns())) throw new HttpException('The worker has stopped', HttpStatus.SERVICE_UNAVAILABLE);
    return { ok: true };
  }
}
