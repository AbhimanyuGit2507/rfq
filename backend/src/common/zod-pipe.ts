import { ArgumentMetadata, Injectable, PipeTransform, HttpStatus } from '@nestjs/common';
import type { ZodError, ZodType } from 'zod';
import { AppError } from './errors.js';

const FIELD_NAMES: Record<string, string> = {
  erpCustomerId: 'customer number',
  erpVendorId: 'supplier number',
  phoneE164: 'phone number',
  qty: 'quantity',
  uom: 'unit',
};

type Issue = ZodError['issues'][number];

function fieldName(path: readonly PropertyKey[]): string {
  const key = path.findLast((p): p is string => typeof p === 'string');
  if (!key) return '';
  return FIELD_NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ').toLowerCase();
}

/** One sentence for the person who filled in the form. */
function explain(issue: Issue): string {
  const field = fieldName(issue.path);
  const label = field && field[0]!.toUpperCase() + field.slice(1);
  // Written by us. The library's own texts begin with one of these words.
  if (issue.code === 'custom' || !/^(Invalid|Too|Unrecognized)\b/.test(issue.message)) {
    // A rule used for many fields, such as "must be more than zero", needs the name of this one.
    return label && /^[a-z\d]/.test(issue.message) ? `${label}: ${issue.message}` : issue.message;
  }
  if (!field) return 'Something in this request is missing or cannot be used';
  const unit = 'origin' in issue && issue.origin === 'string' ? ' characters' : '';
  if (issue.code === 'invalid_type' && /received undefined$/.test(issue.message)) return `Fill in the ${field}`;
  if (issue.code === 'too_small') return Number(issue.minimum) === 1 && issue.origin !== 'number' ? `Fill in the ${field}` : `${label}: at least ${issue.minimum}${unit}`;
  if (issue.code === 'too_big') return `${label}: ${issue.maximum}${unit} at most`;
  if (issue.code === 'invalid_format' && issue.format === 'email') return 'Write a full email address';
  return `${label}: this value cannot be used`;
}

@Injectable()
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodType) {}

  transform(value: unknown, _metadata: ArgumentMetadata): unknown {
    const res = this.schema.safeParse(value);
    if (!res.success) {
      const { issues } = res.error;
      throw new AppError('VALIDATION_FAILED', explain(issues.find((i) => i.code === 'custom') ?? issues[0]!), HttpStatus.BAD_REQUEST, { issues });
    }
    return res.data;
  }
}
