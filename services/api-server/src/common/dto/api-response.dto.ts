import { createId } from '../utils/id';

export interface ApiResponse<T> {
  success: boolean;
  requestId: string;
  data: T | null;
  error: null | {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export function ok<T>(data: T): ApiResponse<T> {
  return {
    success: true,
    requestId: createId('req'),
    data,
    error: null,
  };
}
