import crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../common/errors.js';

const MARK = 'NEW-';

/** The number of a customer who was added here and has none of the ERP's yet. */
export const newCustomerNumber = () => `${MARK}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

/** What the ERP knows this customer by, or null while it does not know them. */
export const erpNumberOf = (c: { erp_customer_id: string } | null | undefined): string | null =>
  c && !c.erp_customer_id.startsWith(MARK) ? c.erp_customer_id : null;

/** The sync finds a customer added here by the name, once the ERP has one of the same name. */
export function assertInErp(c: { erp_customer_id: string; name: string }): void {
  if (erpNumberOf(c)) return;
  throw new AppError(
    'VALIDATION_FAILED',
    `${c.name} is not in your ERP yet. Add the customer there under the same name, sync your ERP, and then try again.`,
    HttpStatus.BAD_REQUEST,
  );
}
