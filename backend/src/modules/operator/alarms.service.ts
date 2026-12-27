import { Injectable } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { reportError } from '../../common/error-tracking.js';
import { logJson } from '../../common/logger.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';

const DAY = 86_400;

/** Tells the people who run Counterdesk that something needs them: in the log, in the error tracker and by email. */
@Injectable()
export class OperatorAlarms {
  constructor(
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly mail: SystemMailService,
  ) {}

  /** The same alarm again only after a day, or once it was cleared. */
  async raise(key: string, title: string, lines: string[], after: string): Promise<void> {
    if ((await this.redis.getClient().set(`alarm:${key}`, '1', 'EX', DAY, 'NX')) !== 'OK') return;
    logJson('error', title, { alarm: key });
    void reportError(new Error(title), { where: `alarm: ${key}` });
    const body = systemMail({ title, lines, button: { label: 'Open the super admin panel', url: `${getConfig().WEB_BASE_URL}/super-admin` }, after });
    for (const to of await this.platform.operatorAddresses()) await this.mail.send(to, title, body);
  }

  async clear(key: string): Promise<void> {
    await this.redis.getClient().del(`alarm:${key}`);
  }
}
