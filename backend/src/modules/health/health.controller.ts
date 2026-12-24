import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/auth.guard.js';
import { HealthService } from './health.service.js';

@Controller('v1/health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Public()
  @Get()
  health() {
    return this.healthService.check();
  }
}
