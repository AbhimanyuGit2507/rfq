import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import type { TenantTx } from './tenancy.service.js';

/** An id from a request has to be one of this company. Of a customer of another one it only says that it is unknown. */
export async function assertCustomer(tx: TenantTx, id: string | null | undefined) {
  if (id && !(await tx.customer.findUnique({ where: { id }, select: { id: true } }))) {
    throw new AppError('NOT_FOUND', 'Customer not found', HttpStatus.NOT_FOUND);
  }
}

export async function assertItem(tx: TenantTx, id: string | null | undefined) {
  if (id && !(await tx.catalogItem.findUnique({ where: { id }, select: { id: true } }))) {
    throw new AppError('NOT_FOUND', 'Item not found', HttpStatus.NOT_FOUND);
  }
}
