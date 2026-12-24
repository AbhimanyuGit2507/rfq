import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../common/errors.js';

/**
 * Accepts an attachment key only if it is one this tenant's upload session could have issued for
 * this attachment: att/<tenant>/<yyyy>/<mm>/<attachment id>-<safe name>. Anything else, including
 * another tenant's key, is refused before storage is touched.
 */
export function assertUploadKey(tenantId: string, attachmentId: string, key: string): void {
  const m = /^att\/([^/]+)\/\d{4}\/\d{2}\/([^/]+)$/.exec(key);
  if (m?.[1] !== tenantId || !m[2]?.startsWith(`${attachmentId}-`) || !/^[a-zA-Z0-9._-]+$/.test(m[2])) {
    throw new AppError(
      'VALIDATION_FAILED',
      'The uploaded file does not belong to this upload. Upload it again.',
      HttpStatus.BAD_REQUEST,
    );
  }
}
