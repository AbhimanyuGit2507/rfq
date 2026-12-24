import { ArgumentMetadata, Injectable, PipeTransform, HttpStatus } from '@nestjs/common';
import type { ZodType } from 'zod';
import { AppError } from './errors.js';

@Injectable()
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodType) {}

  transform(value: unknown, _metadata: ArgumentMetadata): unknown {
    const res = this.schema.safeParse(value);
    if (!res.success) {
      throw new AppError('VALIDATION_FAILED', res.error.issues.find((i) => i.code === 'custom')?.message ?? 'Validation failed', HttpStatus.BAD_REQUEST, {
        issues: res.error.issues,
      });
    }
    return res.data;
  }
}

