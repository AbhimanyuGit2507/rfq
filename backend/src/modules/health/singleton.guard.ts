import { Injectable } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';

/**
 * Phase 2+: Redis Socket.IO adapter & emitter are active, so multi-replica API/worker
 * deployments are enabled (ADR-006 / §6.2).
 */
@Injectable()
export class SingletonGuardService {
  onModuleInit(): void {
    const cfg = getConfig();
    logJson('info', 'Process mode initialized with Redis Socket.IO fan-out', { mode: cfg.MODE });
  }
}
