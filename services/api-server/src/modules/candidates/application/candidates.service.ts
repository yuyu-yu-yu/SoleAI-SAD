import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  SEARCH_PROVIDER,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { MoreCandidatesDto } from '../dto/more-candidates.dto';
import {
  CANDIDATE_CURSOR_ADAPTER,
  CandidateCursorAdapter,
} from './candidate-cursor-adapter.interface';
import {
  CANDIDATE_ITEM_ADAPTER,
  CandidateItemAdapter,
} from './candidate-item-adapter.interface';
import {
  CANDIDATE_SEARCH_CONTEXT_ADAPTER,
  CandidateSearchContextAdapter,
} from './candidate-search-context-adapter.interface';
import {
  CANDIDATE_VIEW_ADAPTER,
  CandidateViewAdapter,
} from './candidate-view-adapter.interface';

@Injectable()
export class CandidatesService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
    @Inject(CANDIDATE_CURSOR_ADAPTER)
    private readonly candidateCursorAdapter: CandidateCursorAdapter,
    @Inject(CANDIDATE_ITEM_ADAPTER)
    private readonly candidateItemAdapter: CandidateItemAdapter,
    @Inject(CANDIDATE_SEARCH_CONTEXT_ADAPTER)
    private readonly candidateSearchContextAdapter: CandidateSearchContextAdapter,
    @Inject(CANDIDATE_VIEW_ADAPTER)
    private readonly candidateViewAdapter: CandidateViewAdapter,
  ) {}

  async getCurrentCandidates(sessionId: string) {
    const session = await this.prisma.querySession.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const snapshot = await this.prisma.candidateSnapshot.findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      include: { items: { orderBy: [{ rank: 'asc' }, { amount: 'asc' }] } },
    });
    if (!snapshot) throw new NotFoundException('CANDIDATE_SNAPSHOT_NOT_FOUND');

    const fallbackSnapshot = snapshot.degraded
      ? await this.prisma.fallbackSnapshot.findFirst({
          where: { sessionId },
          orderBy: { createdAt: 'desc' },
        })
      : null;
    const items = snapshot.items.map((item, index) =>
      this.candidateViewAdapter.buildCandidateView(item, snapshot.items, index + 1),
    );
    const cursor = await this.candidateCursorAdapter.findActive(snapshot.id);

    return {
      candidateSnapshotId: snapshot.id,
      degraded: snapshot.degraded,
      appliedFilter: this.candidateViewAdapter.buildAppliedFilterView(snapshot.appliedFilterJson),
      fallback: snapshot.degraded ? this.candidateViewAdapter.buildFallbackView(fallbackSnapshot?.payloadJson ?? null) : null,
      cursor: cursor ? this.candidateCursorAdapter.buildCursorSummaryView(cursor) : null,
      sortOptions: this.candidateViewAdapter.buildSortOptions(),
      searchProgress: this.candidateViewAdapter.buildSearchProgress(
        items as Array<{ platformName: string; candidateItemId: string }>,
      ),
      requiredInfo: this.candidateViewAdapter.buildRequiredInfoView(),
      items,
    };
  }

  async getMoreCandidates(sessionId: string, dto: MoreCandidatesDto) {
    const limit = this.candidateCursorAdapter.normalizeLimit(dto.limit);
    const context = await this.buildMoreContext(sessionId, dto.cursor, limit);
    if (context.cursor.exhausted) {
      return {
        candidateSnapshotId: context.snapshot.id,
        cursor: this.candidateCursorAdapter.buildCursorView(
          context.cursor,
          context.cursor.offset,
          context.cursor.offset,
        ),
        items: [],
      };
    }
    if (!this.searchProvider.searchMoreShoes) {
      throw new InternalServerErrorException('SEARCH_PROVIDER_DOES_NOT_SUPPORT_MORE_CANDIDATES');
    }

    const moreCandidates = await this.searchProvider.searchMoreShoes({
      keywords: context.keywords,
      filters: context.filterRaw,
      profile: context.profile,
      queryEmbedding: context.queryEmbedding,
      queryImageUrl: null,
      excludeProductKeys: context.excludeProductKeys,
      limit,
    });
    const startRank = context.snapshot.items.length + 1;
    const pageIndex = Math.floor(context.snapshot.items.length / Math.max(context.cursor.limit, 1));
    const createData = moreCandidates.map((item, index) =>
      this.candidateItemAdapter.toCandidateItemCreateManyData({
        snapshotId: context.snapshot.id,
        item,
        rank: startRank + index,
        pageIndex,
      }),
    );

    if (createData.length > 0) {
      await this.prisma.candidateItem.createMany({ data: createData });
    }

    const newOffset = context.snapshot.items.length + createData.length;
    const cursor = await this.candidateCursorAdapter.updateAfterAppend({
      cursor: context.cursor,
      requestedLimit: limit,
      returnedCount: createData.length,
      newOffset,
    });

    const appendedItems = await this.prisma.candidateItem.findMany({
      where: {
        snapshotId: context.snapshot.id,
        rank: {
          gte: startRank,
          lt: startRank + createData.length,
        },
      },
      orderBy: [{ rank: 'asc' }, { amount: 'asc' }],
    });
    const allItems = [...context.snapshot.items, ...appendedItems];

    return {
      candidateSnapshotId: context.snapshot.id,
      cursor: this.candidateCursorAdapter.buildCursorView(
        cursor,
        createData.length > 0 ? startRank : newOffset,
        newOffset,
      ),
      items: appendedItems.map((item, index) =>
        this.candidateViewAdapter.buildCandidateView(item, allItems, startRank + index),
      ),
    };
  }

  async createPaginationCursorForSnapshot(input: {
    sessionId: string;
    candidateSnapshotId: string;
    preprocessSnapshotId?: string | null;
    filter: Record<string, unknown>;
    offset: number;
    limit?: number;
    sortRule?: string | null;
  }) {
    return this.candidateCursorAdapter.createForSnapshot(input);
  }

  async getCandidateDetail(candidateItemId: string) {
    const item = await this.prisma.candidateItem.findUnique({
      where: { id: candidateItemId },
      include: {
        snapshot: {
          include: {
            items: { orderBy: [{ rank: 'asc' }, { amount: 'asc' }] },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('CANDIDATE_ITEM_NOT_FOUND');

    const priceRank = item.snapshot.items.findIndex((candidate) => candidate.id === item.id) + 1;
    return this.candidateViewAdapter.buildCandidateDetailView(
      item,
      item.snapshot.items,
      priceRank,
    );
  }

  private async buildMoreContext(sessionId: string, cursorId: string | undefined, limit: number) {
    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        filterSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        queryImagePreprocessSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        candidateSnapshots: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { items: { orderBy: [{ rank: 'asc' }, { amount: 'asc' }] } },
        },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const snapshot = session.candidateSnapshots[0];
    if (!snapshot) throw new NotFoundException('CANDIDATE_SNAPSHOT_NOT_FOUND');

    const preprocess = session.queryImagePreprocessSnapshots[0];
    if (!preprocess || preprocess.status !== 'ready') {
      throw new BadRequestException('QUERY_IMAGE_PREPROCESS_NOT_READY');
    }

    const queryEmbedding =
      this.candidateSearchContextAdapter.toQueryEmbedding(preprocess);
    if (queryEmbedding.length === 0) {
      throw new BadRequestException('QUERY_EMBEDDING_VECTOR_NOT_AVAILABLE');
    }

    const activeFilter = session.filterSnapshots[0] ?? null;
    const filterRaw = this.candidateSearchContextAdapter.toFilterRaw(activeFilter);
    const usableCursor = await this.candidateCursorAdapter.resolveForSnapshot({
      cursorId,
      sessionId,
      candidateSnapshotId: snapshot.id,
      preprocessSnapshotId: preprocess.id,
      filter: filterRaw,
      offset: snapshot.items.length,
      limit,
      sortRule: this.toString(filterRaw.sortRule),
    });

    const profile = this.candidateSearchContextAdapter.toProfile(session.profileSnapshot);
    const keywords = this.candidateSearchContextAdapter.toKeywords(
      session.profileSnapshot,
    );

    return {
      session,
      snapshot,
      preprocess,
      cursor: usableCursor,
      profile,
      keywords,
      filterRaw,
      queryEmbedding,
      excludeProductKeys: this.candidateItemAdapter.extractReturnedProductKeys(snapshot.items),
    };
  }

  private toString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }
}
