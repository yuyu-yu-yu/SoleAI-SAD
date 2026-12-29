export class CreateTurnDto {
  message: string;
  filters?: Record<string, unknown>;
  operationId?: string;
  expectedRevision?: number;
  cropId?: string | null;
  sourceCandidateSnapshotId?: string | null;
}
