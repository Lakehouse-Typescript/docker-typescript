import { ImageEngineError } from '../images/errors.js';
import { InvalidImageReferenceError } from '../images/reference.js';

export class RequestApiError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'RequestApiError';
    this.statusCode = statusCode;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function stringArrayField(value: unknown): string[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new RequestApiError(400, 'Expected an array of strings');
  }
  return [...value];
}

export function errorMessage(error: unknown): string {
  if (error instanceof RequestApiError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function statusCodeForError(error: unknown): number {
  if (error instanceof RequestApiError || error instanceof ImageEngineError) {
    return error.statusCode;
  }
  if (error instanceof InvalidImageReferenceError) {
    return 400;
  }
  return 500;
}

export function isRequestApiError<Value extends RequestApiError['statusCode']>(
  error: unknown, status: Value, ...others: Value[]
): error is RequestApiError & { readonly statusCode: Value };
export function isRequestApiError(error: unknown, ...statuses: RequestApiError['statusCode'][]): error is RequestApiError;
export function isRequestApiError(error: unknown, ...statuses: RequestApiError['statusCode'][]): error is RequestApiError {
  return error instanceof RequestApiError &&
    (statuses.length === 0 || statuses.includes(error.statusCode));
}
