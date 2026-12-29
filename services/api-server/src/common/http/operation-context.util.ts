import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { stableHash } from '../../cache/cache-key.util';

export interface SessionView {
  sessionId: string;
  revision: number;
  cropId: string | null;
  candidateSnapshotId: string | null;
}

export interface StrictOperationContext {
  mode: 'strict';
  expectedRevision: number;
  cropId: string | null;
  sourceCandidateSnapshotId: string | null;
  operationId: string | null;
}

export interface LegacyOperationContext {
  mode: 'legacy';
  expectedRevision: null;
  cropId: null;
  sourceCandidateSnapshotId: null;
  operationId: null;
}

export type ParsedOperationContext =
  | StrictOperationContext
  | LegacyOperationContext;

const CONTEXT_FIELDS = [
  'expectedRevision',
  'cropId',
  'sourceCandidateSnapshotId',
] as const;

export function parseOperationContext(
  body: unknown,
  options: { requireOperationId: boolean },
): ParsedOperationContext {
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};

  const requiredFields: readonly string[] = options.requireOperationId
    ? ['operationId', ...CONTEXT_FIELDS]
    : [...CONTEXT_FIELDS];

  const allControlFields = ['operationId', ...CONTEXT_FIELDS];
  const presentControlFields = allControlFields.filter(
    (field) => field in record && record[field] !== undefined,
  );

  // Legacy client compatibility: completely omitting every new control field uses current view.
  if (presentControlFields.length === 0) {
    return {
      mode: 'legacy',
      expectedRevision: null,
      cropId: null,
      sourceCandidateSnapshotId: null,
      operationId: null,
    };
  }

  // Partial presence or extra unexpected operationId when not allowed -> 400 INVALID_OPERATION_CONTEXT.
  for (const field of requiredFields) {
    if (!(field in record) || record[field] === undefined) {
      throwInvalidOperationContext();
    }
  }

  const rawRevision = record.expectedRevision;
  if (
    typeof rawRevision !== 'number' ||
    !Number.isInteger(rawRevision) ||
    rawRevision < 0
  ) {
    throwInvalidOperationContext();
  }

  const rawCropId = record.cropId;
  let cropId: string | null;
  if (rawCropId === null) {
    cropId = null;
  } else if (typeof rawCropId === 'string' && rawCropId.trim().length > 0) {
    cropId = rawCropId.trim();
  } else {
    throwInvalidOperationContext();
  }

  const rawSourceSnapshotId = record.sourceCandidateSnapshotId;
  let sourceCandidateSnapshotId: string | null;
  if (rawSourceSnapshotId === null) {
    sourceCandidateSnapshotId = null;
  } else if (
    typeof rawSourceSnapshotId === 'string' &&
    rawSourceSnapshotId.trim().length > 0
  ) {
    sourceCandidateSnapshotId = rawSourceSnapshotId.trim();
  } else {
    throwInvalidOperationContext();
  }

  let operationId: string | null = null;
  if (options.requireOperationId) {
    const rawOpId = record.operationId;
    if (typeof rawOpId !== 'string' || rawOpId.trim().length === 0) {
      throwInvalidOperationContext();
    }
    operationId = rawOpId.trim();
  }

  return {
    mode: 'strict',
    expectedRevision: rawRevision,
    cropId,
    sourceCandidateSnapshotId,
    operationId,
  };
}

export function stripOperationContextFields<T extends Record<string, unknown>>(
  body: T,
): Omit<
  T,
  'operationId' | 'expectedRevision' | 'cropId' | 'sourceCandidateSnapshotId'
> {
  const copy: Record<string, unknown> = { ...body };
  delete copy.operationId;
  delete copy.expectedRevision;
  delete copy.cropId;
  delete copy.sourceCandidateSnapshotId;
  return copy as Omit<
    T,
    'operationId' | 'expectedRevision' | 'cropId' | 'sourceCandidateSnapshotId'
  >;
}

export function computeOperationFingerprint(input: {
  operationType: string;
  message?: string;
  filters?: Record<string, unknown> | null;
  expectedRevision: number;
  cropId: string | null;
  sourceCandidateSnapshotId: string | null;
}): string {
  return stableHash({
    operationType: input.operationType,
    message: input.message ?? null,
    filters: input.filters ?? null,
    expectedRevision: input.expectedRevision,
    cropId: input.cropId,
    sourceCandidateSnapshotId: input.sourceCandidateSnapshotId,
  });
}

export function buildSessionView(session: {
  id: string;
  revision?: number | null;
  activeCropId?: string | null;
  activeCandidateSnapshotId?: string | null;
}): SessionView {
  return {
    sessionId: session.id,
    revision: typeof session.revision === 'number' ? session.revision : 0,
    cropId: session.activeCropId ?? null,
    candidateSnapshotId: session.activeCandidateSnapshotId ?? null,
  };
}

export function viewsMatchContext(
  view: SessionView,
  expected: {
    expectedRevision: number;
    cropId: string | null;
    sourceCandidateSnapshotId: string | null;
  },
): boolean {
  return (
    view.revision === expected.expectedRevision &&
    view.cropId === expected.cropId &&
    view.candidateSnapshotId === expected.sourceCandidateSnapshotId
  );
}

export function assertSessionAccess(
  session: { id: string; userId: string | null },
  callerUserId?: string | null,
): void {
  if (!session.userId) return;
  if (!callerUserId) {
    throw new UnauthorizedException({
      message: 'AUTH_TOKEN_REQUIRED',
      details: {},
    });
  }
  if (session.userId !== callerUserId) {
    throw new ForbiddenException({
      message: 'SESSION_ACCESS_DENIED',
      details: {},
    });
  }
}

export function throwInvalidOperationContext(): never {
  throw new BadRequestException({
    message: 'INVALID_OPERATION_CONTEXT',
    details: {},
  });
}

export function throwStaleView(currentView: SessionView): never {
  throw new ConflictException({
    message: 'STALE_VIEW',
    currentView,
  });
}

export function throwOperationIdReused(): never {
  throw new ConflictException({
    message: 'OPERATION_ID_REUSED',
    details: {},
  });
}

export function throwWriteBusy(): never {
  throw new ServiceUnavailableException({
    message: 'WRITE_BUSY',
    details: {},
  });
}

export function throwCatalogRevisionChanged(): never {
  throw new ConflictException({
    message: 'CATALOG_REVISION_CHANGED',
    details: {},
  });
}

export function isPrismaUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'P2002') return true;
  const message =
    error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'P2024' || code === 'P2034' || code === 'P1008') return true;
  const message =
    error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|database is locked|Transaction API error|timed out/i.test(
    message,
  );
}

export async function withSqliteBusyRetry<T>(
  work: () => Promise<T>,
  options: { maxAttempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 15);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!isSqliteBusyError(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, baseDelayMs * attempt),
        );
      }
    }
  }
  void lastError;
  throwWriteBusy();
}
