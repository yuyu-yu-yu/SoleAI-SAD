import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { fromJson } from '../../../common/utils/json';

export interface SessionSearchEvent {
  type: string;
  sessionId: string;
  data: Record<string, unknown>;
}

@Injectable()
export class SearchEventsService {
  constructor(private readonly prisma: PrismaService) {}

  async buildReplayEvents(sessionId: string): Promise<SessionSearchEvent[]> {
    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        queryImagePreprocessSnapshots: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        candidateSnapshots: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { items: true },
        },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const candidateSnapshot = session.candidateSnapshots[0] ?? null;
    const preprocessSnapshot = session.queryImagePreprocessSnapshots[0] ?? null;
    const profileRaw = session.profileSnapshot
      ? fromJson<Record<string, unknown>>(session.profileSnapshot.rawJson, {})
      : {};
    const candidateItems = candidateSnapshot?.items ?? [];

    return [
      {
        type: 'search_started',
        sessionId,
        data: {
          status: session.status,
          stage: session.stage,
          startedAt: session.startedAt.toISOString(),
        },
      },
      {
        type: 'profile_ready',
        sessionId,
        data: {
          productProfile: session.profileSnapshot
            ? {
                category: session.profileSnapshot.category,
                brand: session.profileSnapshot.brand,
                modelLine: profileRaw.modelLine ?? null,
                colorFamily: profileRaw.colorFamily ?? null,
                colorway: profileRaw.colorway ?? null,
                shoeType: profileRaw.shoeType ?? null,
                size: session.profileSnapshot.size,
                color: session.profileSnapshot.color,
                keywords: fromJson<string[]>(session.profileSnapshot.keywordsJson, []),
                confidence: session.profileSnapshot.confidence,
              }
            : null,
        },
      },
      {
        type: 'subject_detected',
        sessionId,
        data: {
          status: preprocessSnapshot?.status ?? 'not_available',
          selectedBox: preprocessSnapshot
            ? fromJson<Record<string, unknown>>(preprocessSnapshot.selectedBoxJson, {})
            : null,
          detectedBoxes: preprocessSnapshot
            ? fromJson<unknown[]>(preprocessSnapshot.detectedBoxesJson, [])
            : [],
          selectionSource: preprocessSnapshot?.selectionSource ?? null,
          imageSize: preprocessSnapshot
            ? {
                width: preprocessSnapshot.imageWidth,
                height: preprocessSnapshot.imageHeight,
              }
            : null,
        },
      },
      {
        type: 'subject_selection_updated',
        sessionId,
        data: {
          preprocessSnapshotId: preprocessSnapshot?.id ?? null,
          selectionSource: preprocessSnapshot?.selectionSource ?? null,
          status: preprocessSnapshot?.status ?? 'not_available',
        },
      },
      {
        type: 'recall_completed',
        sessionId,
        data: {
          candidateSnapshotId: candidateSnapshot?.id ?? null,
          candidateCount: candidateItems.length,
          degraded: candidateSnapshot?.degraded ?? session.degraded,
        },
      },
      {
        type: 'embedding_ready',
        sessionId,
        data: {
          preprocessSnapshotId: preprocessSnapshot?.id ?? null,
          provider: preprocessSnapshot?.embeddingProvider ?? null,
          model: preprocessSnapshot?.embeddingModel ?? null,
          dimension: preprocessSnapshot?.embeddingDimension ?? null,
          vectorHash: preprocessSnapshot?.embeddingVectorHash ?? null,
        },
      },
      {
        type: 'verify_progress',
        sessionId,
        data: {
          verifiedCount: candidateItems.length,
          totalSelectedForVerification: candidateItems.length,
        },
      },
      {
        type: 'candidate_batch',
        sessionId,
        data: {
          candidateSnapshotId: candidateSnapshot?.id ?? null,
          items: candidateItems.map((item) => ({
            candidateItemId: item.id,
            title: item.title,
            platformName: item.platformName,
            price: { amount: item.amount, currency: item.currency },
            stockStatus: item.stockStatus,
            coverImageUrl: item.coverImageUrl,
            productUrl: item.productUrl,
            matchSummary: fromJson<Record<string, unknown>>(item.matchSummaryJson, {}),
          })),
        },
      },
      {
        type: 'search_completed',
        sessionId,
        data: {
          candidateSnapshotId: candidateSnapshot?.id ?? null,
          candidateCount: candidateItems.length,
          degraded: candidateSnapshot?.degraded ?? session.degraded,
          completedAt: new Date().toISOString(),
        },
      },
    ];
  }
}
