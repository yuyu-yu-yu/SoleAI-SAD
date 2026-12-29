import { ConflictException } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import configuration from '../../src/common/config/configuration';
import { PersistenceModule } from '../../src/persistence/prisma/persistence.module';
import { PrismaService } from '../../src/persistence/prisma/prisma.service';
import { ProductPoolModule } from '../../src/modules/product-pool/product-pool.module';
import { ProductPoolService } from '../../src/modules/product-pool/application/product-pool.service';
import { CatalogRevisionService } from '../../src/modules/product-pool/application/catalog-revision.service';
import {
  HANDOFF_QUOTE_WINDOW_MS,
  OfferQuoteService,
  OfferScopeKey,
  REGULAR_QUOTE_WINDOW_MS,
} from '../../src/modules/product-pool/application/offer-quote.service';
import { EMBEDDING_PROVIDER } from '../../src/modules/product-pool/application/embedding.constants';
import { SessionsModule } from '../../src/modules/sessions/sessions.module';
import { SessionsService } from '../../src/modules/sessions/application/sessions.service';
import { CandidatesModule } from '../../src/modules/candidates/candidates.module';
import { CandidatesService } from '../../src/modules/candidates/application/candidates.service';
import { TurnsModule } from '../../src/modules/turns/turns.module';
import { TurnsService } from '../../src/modules/turns/application/turns.service';
import { CONVERSATION_INTENT_ADAPTER } from '../../src/modules/turns/application/conversation-intent-adapter.interface';
import { SEARCH_PROVIDER } from '../../src/adapters/search-provider/search-provider.interface';
import { SEARCH_QUERY_EMBEDDING_ADAPTER } from '../../src/modules/product-pool/application/search-query-embedding-adapter.interface';
import { SESSION_PRODUCT_PROFILE_ADAPTER } from '../../src/modules/sessions/application/session-product-profile-adapter.interface';
import { QUERY_IMAGE_CONTENT_ADAPTER } from '../../src/modules/sessions/application/query-image-content-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../src/adapters/storage/storage.constants';
import { createIsolatedSqliteDb, RunRecord } from './common-harness';

export interface ExpBResult {
  runs: RunRecord[];
  summaryByCaseSchedule: Record<string, Record<string, unknown>>;
  baselineDefectControls: Record<string, unknown>;
}

const B_PRODUCTS = [
  { id: 'X', platform: 'xianyu', price: '179' },
  { id: 'Tao', platform: 'taobao', price: '189' },
  { id: 'Mall', platform: 'tmall', price: '219' },
];

async function bootExpBEnv(options: {
  databaseUrl: string;
  parseHook?: (msg: string) => Promise<void>;
  emptySearchRef?: { value: boolean };
}) {
  process.env.DATABASE_URL = options.databaseUrl;
  process.env.A3_CACHE_MODE = 'm1';
  process.env.VISUAL_VERIFY_MAX_CANDIDATES = '0';

  const embedSpy = {
    embedImage: async () => ({
      provider: 'test_stub',
      modelName: 'test-v1',
      dimension: 4,
      vector: [0.5, 0.5, 0.5, 0.5],
      vectorHash: 'vh_test',
    }),
    callCount: 0,
  };

  const mod: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
      PersistenceModule,
      ProductPoolModule,
      CandidatesModule,
      SessionsModule,
      TurnsModule,
    ],
  })
    .overrideProvider(CONVERSATION_INTENT_ADAPTER)
    .useValue({
      parseTurn: async (ctx: { latestUserMessage: string }) => {
        if (options.parseHook) {
          await options.parseHook(ctx.latestUserMessage);
        }
        const msg = ctx.latestUserMessage;
        if (msg.includes('不要二手')) {
          return {
            intent: 'refine_filter',
            confidence: 0.96,
            filterPatch: { platformsExclude: ['xianyu'] },
            filterRemove: [],
            shouldResetPreviousFilters: false,
            assistantMessage: '已为您排除闲鱼二手商品。',
            raw: {},
          };
        }
        if (msg.includes('200')) {
          return {
            intent: 'refine_filter',
            confidence: 0.96,
            filterPatch: { priceMax: '200' },
            filterRemove: [],
            shouldResetPreviousFilters: false,
            assistantMessage: '已设置预算不超过200元。',
            raw: {},
          };
        }
        if (msg.includes('天猫')) {
          return {
            intent: 'refine_filter',
            confidence: 0.96,
            filterPatch: { platformsInclude: ['tmall'] },
            filterRemove: [],
            shouldResetPreviousFilters: false,
            assistantMessage: '已筛选只看天猫。',
            raw: {},
          };
        }
        return {
          intent: 'general_chat',
          confidence: 0.9,
          filterPatch: {},
          filterRemove: [],
          shouldResetPreviousFilters: false,
          assistantMessage: '好的。',
          raw: {},
        };
      },
    })
    .overrideProvider(SEARCH_PROVIDER)
    .useValue({
      searchShoes: async (input: { filters?: Record<string, unknown> }) => {
        if (options.emptySearchRef?.value) return [];
        const f = input.filters ?? {};
        const excl = new Set(
          Array.isArray(f.platformsExclude)
            ? f.platformsExclude.map((s) => String(s).toLowerCase())
            : [],
        );
        const incl = new Set(
          Array.isArray(f.platformsInclude)
            ? f.platformsInclude.map((s) => String(s).toLowerCase())
            : [],
        );
        const max = f.priceMax ? Number(f.priceMax) : null;
        return B_PRODUCTS.filter((p) => {
          if (excl.has(p.platform)) return false;
          if (incl.size > 0 && !incl.has(p.platform)) return false;
          if (max !== null && Number(p.price) > max) return false;
          return true;
        }).map((p) => ({
          title: p.id,
          platformName: p.platform,
          amount: p.price,
          currency: 'CNY',
          shopName: `${p.platform}_shop`,
          shopType: 'official',
          stockStatus: 'in_stock' as const,
          coverImageUrl: `https://example.invalid/${p.id}.jpg`,
          productUrl: `https://example.invalid/${p.id}`,
          matchSummary: { displayScore: 0.9, matchScore: 0.9 },
          normalizedAttributes: { productId: p.id, category: 'shoe' },
          rawPayload: {},
          recommendationReason: ['synthetic'],
          productPoolKey: `${p.id}:product`,
        }));
      },
    })
    .overrideProvider(SEARCH_QUERY_EMBEDDING_ADAPTER)
    .useValue({ buildQueryEmbedding: async () => [0.5, 0.5, 0.5, 0.5] })
    .overrideProvider(SESSION_PRODUCT_PROFILE_ADAPTER)
    .useValue({
      identifyProductProfile: async () => ({
        category: 'shoe',
        brand: 'Adidas',
        modelLine: 'Samba',
        colorFamily: 'white',
        colorway: 'white',
        shoeType: 'lifestyle',
        size: null,
        color: 'white',
        keywords: ['Adidas', 'white'],
        styleTags: [],
        sceneTags: [],
        confidence: 0.9,
        raw: {},
      }),
      classifyProductCategory: async () => ({
        category: 'shoe',
        confidence: 0.95,
        raw: {},
      }),
    })
    .overrideProvider(QUERY_IMAGE_CONTENT_ADAPTER)
    .useValue({
      readMetadata: async () => ({ width: 480, height: 480, format: 'jpeg' }),
      cropForEmbedding: async () => ({
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
        metadata: { width: 320, height: 320, format: 'jpeg' },
        cropRegionPx: { left: 48, top: 48, width: 288, height: 288 },
        strategy: 'test_stub_crop',
      }),
    })
    .overrideProvider(EMBEDDING_PROVIDER)
    .useValue({
      embedImage: async () => {
        embedSpy.callCount += 1;
        return embedSpy.embedImage();
      },
    })
    .overrideProvider(OBJECT_STORAGE_ADAPTER)
    .useValue({
      putImage: async () => ({
        bucketGroup: 'demo',
        objectKey: 'crop/test.jpg',
        publicUrl: 'https://example.invalid/crop.jpg',
      }),
      getSignedReadUrl: async () => 'https://example.invalid/signed.jpg',
    })
    .compile();

  return {
    mod,
    prisma: mod.get(PrismaService),
    turns: mod.get(TurnsService),
    sessions: mod.get(SessionsService),
    candidates: mod.get(CandidatesService),
    pool: mod.get(ProductPoolService),
    catalogRev: mod.get(CatalogRevisionService),
    quotes: mod.get(OfferQuoteService),
    embedSpy,
  };
}

async function seedTurn3Rev12Session(
  prisma: PrismaService,
  sessionId: string,
  ids: { cropId?: string; snapId?: string } = {},
) {
  const cropId = ids.cropId ?? 'crop-a';
  const snapId = ids.snapId ?? 'snap-3';
  const assetId = `asset_${sessionId}`;
  await prisma.imageAsset.create({
    data: {
      id: assetId,
      assetGroupId: `ag_${sessionId}`,
      variantType: 'demo_asset',
      bucketGroup: 'demo',
      objectKey: `${sessionId}.jpg`,
      uploadStatus: 'registered',
    },
  });
  await prisma.querySession.create({
    data: {
      id: sessionId,
      assetId,
      status: 'ready',
      stage: 'candidate_ready',
      entrySource: 'exp_b',
      categoryHint: 'shoe',
      currentTurnIndex: 3,
      revision: 12,
      activeCropId: cropId,
      activeCandidateSnapshotId: snapId,
      degraded: false,
      profileSnapshot: {
        create: {
          id: `prof_${sessionId}`,
          category: 'shoe',
          keywordsJson: '["shoe"]',
          rawJson: JSON.stringify({ detailedProfileStatus: 'ready', sourceCropId: cropId }),
        },
      },
      queryImagePreprocessSnapshots: {
        create: {
          id: cropId,
          assetId,
          selectionSource: 'user_initial',
          status: 'ready',
          embeddingVectorJson: JSON.stringify([0.5, 0.5, 0.5, 0.5]),
          cropImageRefJson: JSON.stringify({ publicUrl: `https://example.invalid/${cropId}.jpg` }),
        },
      },
      filterSnapshots: {
        create: {
          id: `flt_${sessionId}`,
          turnIndex: 3,
          rawJson: JSON.stringify({ sortRule: 'relevance_desc' }),
        },
      },
      candidateSnapshots: {
        create: {
          id: snapId,
          turnIndex: 3,
          degraded: false,
          appliedFilterJson: '{}',
          items: {
            create: B_PRODUCTS.map((p, idx) => ({
              id: `${sessionId}_item_${p.id}`,
              title: p.id,
              platformName: p.platform,
              amount: p.price,
              stockStatus: 'in_stock',
              rank: idx + 1,
              normalizedAttributesJson: JSON.stringify({ productId: p.id }),
            })),
          },
        },
      },
    },
  });
}

function errorCodeOf(err: unknown): string {
  if (err && typeof err === 'object' && 'getResponse' in err) {
    const resp = (err as ConflictException).getResponse();
    if (typeof resp === 'string') return resp;
    if (resp && typeof resp === 'object' && 'message' in resp) {
      return String((resp as { message: unknown }).message);
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export async function runExperimentB(options: {
  reps?: number;
  baselineProbeEvidence?: Record<string, unknown> | null;
} = {}): Promise<ExpBResult> {
  const reps = options.reps ?? 10;
  const runs: RunRecord[] = [];
  const summaryByCaseSchedule: Record<string, Record<string, unknown>> = {};

  // ---- 1. B1: Async barrier schedules (A_first, B_first, release_both) + serial controls ----
  const b1BarrierSchedules = ['A_first', 'B_first', 'release_both'] as const;
  for (const schedule of b1BarrierSchedules) {
    let passCount = 0;
    let totalAcceptedFirst = 0;
    let totalStaleViewConflicts = 0;
    let totalWriteBusy = 0;
    let totalSilentLostUpdates = 0;

    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`b1-${schedule}-${rep}`);

      // Async barrier: pause BOTH callers AFTER reading rev 12 and entering parseTurn!
      let arrivedCount = 0;
      let bothArrivedResolve!: () => void;
      const bothArrived = new Promise<void>((r) => { bothArrivedResolve = r; });
      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => { releaseA = r; });
      let releaseB!: () => void;
      const gateB = new Promise<void>((r) => { releaseB = r; });

      const env = await bootExpBEnv({
        databaseUrl: db.databaseUrl,
        parseHook: async (msg) => {
          if (arrivedCount >= 2) return;
          arrivedCount += 1;
          if (arrivedCount === 2) bothArrivedResolve();
          if (msg.includes('不要二手')) {
            await gateA;
          } else {
            await gateB;
          }
        },
      });

      try {
        const sid = `sess_b1_${schedule}_${rep}`;
        await seedTurn3Rev12Session(env.prisma, sid);

        const reqA = {
          message: '不要二手',
          filters: { searchPipelineMode: 'light_tag_ann_fusion' },
          operationId: `41010a10-502f-48a3-acd1-00000001${String(rep).padStart(4, '0')}`,
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        };
        const reqB = {
          message: '预算不超过200元',
          filters: { searchPipelineMode: 'light_tag_ann_fusion' },
          operationId: `41010a10-502f-48a3-acd1-00000002${String(rep).padStart(4, '0')}`,
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        };

        const pA = env.turns.createTurn(sid, reqA);
        const pB = env.turns.createTurn(sid, reqB);
        await bothArrived;

        let settledA: PromiseSettledResult<any>;
        let settledB: PromiseSettledResult<any>;
        if (schedule === 'A_first') {
          releaseA();
          settledA = (await Promise.allSettled([pA]))[0];
          releaseB();
          settledB = (await Promise.allSettled([pB]))[0];
        } else if (schedule === 'B_first') {
          releaseB();
          settledB = (await Promise.allSettled([pB]))[0];
          releaseA();
          settledA = (await Promise.allSettled([pA]))[0];
        } else {
          releaseA();
          releaseB();
          [settledA, settledB] = await Promise.allSettled([pA, pB]);
        }

        const firstResults = [
          { who: 'A', res: settledA },
          { who: 'B', res: settledB },
        ];
        const accepted = firstResults.filter((r) => r.res.status === 'fulfilled');
        const rejected = firstResults.filter((r) => r.res.status === 'rejected');
        const staleRejects = rejected.filter(
          (r) => r.res.status === 'rejected' && errorCodeOf(r.res.reason) === 'STALE_VIEW',
        );
        const busyRejects = rejected.filter(
          (r) => r.res.status === 'rejected' && errorCodeOf(r.res.reason) === 'WRITE_BUSY',
        );

        totalAcceptedFirst += accepted.length;
        totalStaleViewConflicts += staleRejects.length;
        totalWriteBusy += busyRejects.length;

        // Refresh session view and resubmit the rejected caller with a NEW operationId!
        const refreshed = (await env.sessions.getSession(sid)) as {
          view: { revision: number; cropId: string | null; candidateSnapshotId: string | null };
        };
        const loser = rejected[0]?.who ?? 'B';
        const reapplyReq = {
          message: loser === 'B' ? '预算不超过200元' : '不要二手',
          filters: { searchPipelineMode: 'light_tag_ann_fusion' },
          operationId: `41010a10-502f-48a3-acd1-00000003${String(rep).padStart(4, '0')}`,
          expectedRevision: refreshed.view.revision,
          cropId: refreshed.view.cropId,
          sourceCandidateSnapshotId: refreshed.view.candidateSnapshotId,
        };
        const reapplyRes = (await env.turns.createTurn(sid, reapplyReq)) as Record<string, any>;

        const finalSession = await env.prisma.querySession.findUnique({ where: { id: sid } });
        const dbTurns = await env.prisma.sessionTurn.findMany({
          where: { sessionId: sid },
          orderBy: { turnIndex: 'asc' },
        });
        const dbMsgs = await env.prisma.conversationMessage.findMany({ where: { sessionId: sid } });
        const dbReceipts = await env.prisma.sessionOperationReceipt.findMany({ where: { sessionId: sid } });
        const finalMembers = (reapplyRes.candidates.items as Array<{ title: string }>).map((i) => i.title);
        const eff = reapplyRes.effectiveFilter as Record<string, unknown>;
        const silentLost =
          !(
            Array.isArray(eff.platformsExclude) &&
            eff.platformsExclude.includes('xianyu') &&
            String(eff.priceMax) === '200'
          );
        if (silentLost) totalSilentLostUpdates += 1;

        const passed =
          accepted.length === 1 &&
          staleRejects.length === 1 &&
          busyRejects.length === 0 &&
          !silentLost &&
          finalSession?.currentTurnIndex === 5 &&
          finalSession?.revision === 14 &&
          dbTurns.map((t) => t.turnIndex).join(',') === '4,5' &&
          dbMsgs.length === 4 &&
          dbReceipts.length === 2 &&
          finalMembers.length === 1 &&
          finalMembers[0] === 'Tao';
        if (passed) passCount += 1;

        runs.push({
          runId: `B1-${schedule}-r${rep}`,
          case: 'B1',
          kind: 'concurrency_barrier',
          schedule,
          rep,
          expected: {
            firstAcceptedCount: 1,
            firstStaleViewConflicts: 1,
            silentLostUpdates: 0,
            finalTurnIndex: 5,
            finalRevision: 14,
            finalMembers: ['Tao'],
            addedMessagePairs: 2,
            addedReceipts: 2,
          },
          observed: {
            firstWinner: accepted[0]?.who ?? null,
            firstAcceptedCount: accepted.length,
            firstStaleViewConflicts: staleRejects.length,
            firstWriteBusyCount: busyRejects.length,
            silentLostUpdates: silentLost ? 1 : 0,
            finalTurnIndex: finalSession?.currentTurnIndex ?? null,
            finalRevision: finalSession?.revision ?? null,
            turnIndices: dbTurns.map((t) => t.turnIndex),
            addedMessages: dbMsgs.length,
            addedReceipts: dbReceipts.length,
            finalMembers,
            effectiveFilter: {
              platformsExclude: eff.platformsExclude ?? [],
              priceMax: eff.priceMax ?? null,
            },
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }

    summaryByCaseSchedule[`B1:${schedule}`] = {
      reps,
      passed: passCount,
      failed: reps - passCount,
      totalAcceptedFirst,
      totalStaleViewConflicts,
      totalWriteBusy,
      totalSilentLostUpdates,
    };
  }

  // B1 serial controls (serial A->B and serial B->A, 10 runs each)
  for (const order of ['serial_A_to_B', 'serial_B_to_A'] as const) {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`b1-${order}-${rep}`);
      const env = await bootExpBEnv({ databaseUrl: db.databaseUrl });
      try {
        const sid = `sess_b1_${order}_${rep}`;
        await seedTurn3Rev12Session(env.prisma, sid);
        const firstMsg = order === 'serial_A_to_B' ? '不要二手' : '预算不超过200元';
        const secondMsg = order === 'serial_A_to_B' ? '预算不超过200元' : '不要二手';

        const r1 = (await env.turns.createTurn(sid, {
          message: firstMsg,
          operationId: `41010b10-0001-48a3-acd1-00000001${String(rep).padStart(4, '0')}`,
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        })) as Record<string, any>;
        const r2 = (await env.turns.createTurn(sid, {
          message: secondMsg,
          operationId: `41010b10-0002-48a3-acd1-00000002${String(rep).padStart(4, '0')}`,
          expectedRevision: r1.view.revision,
          cropId: r1.view.cropId,
          sourceCandidateSnapshotId: r1.view.candidateSnapshotId,
        })) as Record<string, any>;

        const members = (r2.candidates.items as Array<{ title: string }>).map((i) => i.title);
        const passed =
          r2.view.revision === 14 &&
          r2.turn.turnIndex === 5 &&
          members.length === 1 &&
          members[0] === 'Tao';
        if (passed) passCount += 1;

        runs.push({
          runId: `B1-${order}-r${rep}`,
          case: 'B1',
          kind: 'serial_control',
          schedule: order,
          rep,
          expected: { finalTurnIndex: 5, finalRevision: 14, finalMembers: ['Tao'] },
          observed: { finalTurnIndex: r2.turn.turnIndex, finalRevision: r2.view.revision, finalMembers: members },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule[`B1:${order}`] = { reps, passed: passCount, failed: reps - passCount };
  }

  // ---- 2. B2: Idempotent retry (lost_response, concurrent_identical_delivery, replay_after_newer_turn) ----
  const b2Schedules = [
    'lost_response',
    'concurrent_identical_delivery',
    'replay_after_newer_turn',
  ] as const;

  for (const schedule of b2Schedules) {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`b2-${schedule}-${rep}`);

      let arrived = 0;
      let releaseBoth!: () => void;
      const barrier = new Promise<void>((r) => { releaseBoth = r; });

      const env = await bootExpBEnv({
        databaseUrl: db.databaseUrl,
        parseHook:
          schedule === 'concurrent_identical_delivery'
            ? async () => {
                arrived += 1;
                if (arrived === 2) releaseBoth();
                if (arrived <= 2) await barrier;
              }
            : undefined,
      });

      try {
        const sid = `sess_b2_${schedule}_${rep}`;
        await seedTurn3Rev12Session(env.prisma, sid);
        const opA = `41010b20-502f-48a3-acd1-00000001${String(rep).padStart(4, '0')}`;
        const reqA = {
          message: '不要二手',
          filters: { searchPipelineMode: 'light_tag_ann_fusion' },
          operationId: opA,
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        };

        let passed = false;
        let observed: Record<string, unknown> = {};

        if (schedule === 'lost_response') {
          const first = (await env.turns.createTurn(sid, reqA)) as Record<string, any>;
          const retry = (await env.turns.createTurn(sid, reqA)) as Record<string, any>;
          const turnsCount = await env.prisma.sessionTurn.count({ where: { sessionId: sid } });
          const msgsCount = await env.prisma.conversationMessage.count({ where: { sessionId: sid } });
          const rcptsCount = await env.prisma.sessionOperationReceipt.count({ where: { sessionId: sid } });

          passed =
            first.replayed === false &&
            retry.replayed === true &&
            retry.turn.turnId === first.turn.turnId &&
            retry.view.revision === 13 &&
            retry.view.candidateSnapshotId === first.view.candidateSnapshotId &&
            turnsCount === 1 &&
            msgsCount === 2 &&
            rcptsCount === 1;
          observed = {
            firstReplayed: first.replayed,
            retryReplayed: retry.replayed,
            sameTurnId: retry.turn.turnId === first.turn.turnId,
            sameSnapshotId: retry.view.candidateSnapshotId === first.view.candidateSnapshotId,
            turnsCount,
            msgsCount,
            rcptsCount,
          };
        } else if (schedule === 'concurrent_identical_delivery') {
          const [r1, r2] = (await Promise.all([
            env.turns.createTurn(sid, reqA),
            env.turns.createTurn(sid, reqA),
          ])) as Array<Record<string, any>>;
          const turnsCount = await env.prisma.sessionTurn.count({ where: { sessionId: sid } });
          const msgsCount = await env.prisma.conversationMessage.count({ where: { sessionId: sid } });
          const rcptsCount = await env.prisma.sessionOperationReceipt.count({ where: { sessionId: sid } });
          const replayedFlags = [r1.replayed, r2.replayed].sort();

          passed =
            replayedFlags[0] === false &&
            replayedFlags[1] === true &&
            r1.turn.turnId === r2.turn.turnId &&
            r1.view.candidateSnapshotId === r2.view.candidateSnapshotId &&
            turnsCount === 1 &&
            msgsCount === 2 &&
            rcptsCount === 1;
          observed = {
            replayedFlags,
            sameTurnId: r1.turn.turnId === r2.turn.turnId,
            sameSnapshotId: r1.view.candidateSnapshotId === r2.view.candidateSnapshotId,
            turnsCount,
            msgsCount,
            rcptsCount,
          };
        } else {
          // replay_after_newer_turn: A commits (rev 13, snap4 [Tao, Mall]), B2 commits (rev 14, snap5 [Tao]),
          // then retry A -> returns rev 13, snap4 [Tao, Mall] while DB stays at rev 14, snap5!
          const resA = (await env.turns.createTurn(sid, reqA)) as Record<string, any>;
          const resB2 = (await env.turns.createTurn(sid, {
            message: '预算不超过200元',
            filters: { searchPipelineMode: 'light_tag_ann_fusion' },
            operationId: `41010b20-502f-48a3-acd1-00000002${String(rep).padStart(4, '0')}`,
            expectedRevision: resA.view.revision,
            cropId: resA.view.cropId,
            sourceCandidateSnapshotId: resA.view.candidateSnapshotId,
          })) as Record<string, any>;

          const replayA = (await env.turns.createTurn(sid, reqA)) as Record<string, any>;
          const dbSess = await env.prisma.querySession.findUnique({ where: { id: sid } });
          const replayMembers = (replayA.candidates.items as Array<{ title: string }>).map((i) => i.title);

          passed =
            replayA.replayed === true &&
            replayA.view.revision === 13 &&
            replayA.view.candidateSnapshotId === resA.view.candidateSnapshotId &&
            replayA.candidates.candidateSnapshotId === resA.view.candidateSnapshotId &&
            replayMembers.join(',') === 'Tao,Mall' &&
            dbSess?.revision === 14 &&
            dbSess?.currentTurnIndex === 5 &&
            dbSess?.activeCandidateSnapshotId === resB2.view.candidateSnapshotId;
          observed = {
            replayReplayed: replayA.replayed,
            replayRevision: replayA.view.revision,
            replaySnapshotMatchesOriginalA:
              replayA.view.candidateSnapshotId === resA.view.candidateSnapshotId,
            replayMembers,
            dbRevisionPreserved: dbSess?.revision ?? null,
            dbTurnIndexPreserved: dbSess?.currentTurnIndex ?? null,
            dbSnapshotPreservedB2:
              dbSess?.activeCandidateSnapshotId === resB2.view.candidateSnapshotId,
          };
        }

        if (passed) passCount += 1;
        runs.push({
          runId: `B2-${schedule}-r${rep}`,
          case: 'B2',
          kind: 'idempotency_replay',
          schedule,
          rep,
          expected: 'one durable effect per operation, original references on replay',
          observed,
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule[`B2:${schedule}`] = { reps, passed: passCount, failed: reps - passCount };
  }

  // ---- 3. B3: Same operationId with changed payload -> 409 OPERATION_ID_REUSED, 0 added rows ----
  {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`b3-${rep}`);
      const env = await bootExpBEnv({ databaseUrl: db.databaseUrl });
      try {
        const sid = `sess_b3_${rep}`;
        await seedTurn3Rev12Session(env.prisma, sid);
        const opId = `41010b30-502f-48a3-acd1-00000001${String(rep).padStart(4, '0')}`;
        await env.turns.createTurn(sid, {
          message: '不要二手',
          operationId: opId,
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        });

        const beforeCounts = {
          turns: await env.prisma.sessionTurn.count({ where: { sessionId: sid } }),
          msgs: await env.prisma.conversationMessage.count({ where: { sessionId: sid } }),
          snaps: await env.prisma.candidateSnapshot.count({ where: { sessionId: sid } }),
          rcpts: await env.prisma.sessionOperationReceipt.count({ where: { sessionId: sid } }),
        };

        let code = '';
        try {
          await env.turns.createTurn(sid, {
            message: '只看天猫',
            operationId: opId,
            expectedRevision: 12,
            cropId: 'crop-a',
            sourceCandidateSnapshotId: 'snap-3',
          });
        } catch (err) {
          code = errorCodeOf(err);
        }

        const afterCounts = {
          turns: await env.prisma.sessionTurn.count({ where: { sessionId: sid } }),
          msgs: await env.prisma.conversationMessage.count({ where: { sessionId: sid } }),
          snaps: await env.prisma.candidateSnapshot.count({ where: { sessionId: sid } }),
          rcpts: await env.prisma.sessionOperationReceipt.count({ where: { sessionId: sid } }),
        };
        const addedRows =
          afterCounts.turns -
          beforeCounts.turns +
          (afterCounts.msgs - beforeCounts.msgs) +
          (afterCounts.snaps - beforeCounts.snaps) +
          (afterCounts.rcpts - beforeCounts.rcpts);

        const passed = code === 'OPERATION_ID_REUSED' && addedRows === 0;
        if (passed) passCount += 1;

        runs.push({
          runId: `B3-changedPayload-r${rep}`,
          case: 'B3',
          kind: 'idempotency_conflict',
          schedule: 'same_operationId_changed_message',
          rep,
          expected: { code: 'OPERATION_ID_REUSED', addedRows: 0 },
          observed: { code, addedRows, beforeCounts, afterCounts },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule['B3:changed_payload'] = { reps, passed: passCount, failed: reps - passCount };
  }

  // ---- 4. B4: Fault after turn write before candidate insert -> full rollback + clean retry ----
  {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`b4-${rep}`);
      const env = await bootExpBEnv({ databaseUrl: db.databaseUrl });
      try {
        const sid = `sess_b4_${rep}`;
        await seedTurn3Rev12Session(env.prisma, sid);
        const opId = `41010b40-502f-48a3-acd1-00000001${String(rep).padStart(4, '0')}`;
        const req = {
          message: '不要二手',
          operationId: opId,
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        };

        let injectedErr = '';
        try {
          await env.turns.createTurn(sid, req, { faultAfterTurnWrite: true });
        } catch (err) {
          injectedErr = errorCodeOf(err);
        }

        const afterFail = {
          turns: await env.prisma.sessionTurn.count({ where: { sessionId: sid } }),
          msgs: await env.prisma.conversationMessage.count({ where: { sessionId: sid } }),
          snaps: await env.prisma.candidateSnapshot.count({ where: { sessionId: sid } }), // baseline has 1 (snap-3)
          rcpts: await env.prisma.sessionOperationReceipt.count({ where: { sessionId: sid } }),
          revision: (await env.prisma.querySession.findUnique({ where: { id: sid } }))?.revision ?? -1,
        };
        const rowsFromFailedAttempt =
          afterFail.turns + afterFail.msgs + (afterFail.snaps - 1) + afterFail.rcpts;

        // Retry with the exact same operationId after fault clears
        const retryRes = (await env.turns.createTurn(sid, req)) as Record<string, any>;
        const afterRetry = {
          turns: await env.prisma.sessionTurn.count({ where: { sessionId: sid } }),
          msgs: await env.prisma.conversationMessage.count({ where: { sessionId: sid } }),
          snaps: await env.prisma.candidateSnapshot.count({ where: { sessionId: sid } }),
          rcpts: await env.prisma.sessionOperationReceipt.count({ where: { sessionId: sid } }),
          revision: (await env.prisma.querySession.findUnique({ where: { id: sid } }))?.revision ?? -1,
        };

        const passed =
          injectedErr === 'INJECTED_TURN_WRITE_FAULT' &&
          rowsFromFailedAttempt === 0 &&
          afterFail.revision === 12 &&
          retryRes.replayed === false &&
          afterRetry.turns === 1 &&
          afterRetry.msgs === 2 &&
          afterRetry.snaps === 2 &&
          afterRetry.rcpts === 1 &&
          afterRetry.revision === 13;
        if (passed) passCount += 1;

        runs.push({
          runId: `B4-faultRollback-r${rep}`,
          case: 'B4',
          kind: 'atomic_rollback',
          schedule: 'fault_after_turn_write_before_candidate_insert',
          rep,
          expected: { rowsFromFailedAttempt: 0, turnsAfterRetry: 1, revisionAfterRetry: 13 },
          observed: { injectedErr, rowsFromFailedAttempt, afterFail, afterRetry },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule['B4:fault_rollback'] = { reps, passed: passCount, failed: reps - passCount };
  }

  // ---- 5. Controls & Boundaries (Cart, Late-label/Recrop/Empty-Refine, Rollback + Quote boundaries) ----
  // 5a. Cart controls (10 runs)
  {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`cart-${rep}`);
      const env = await bootExpBEnv({ databaseUrl: db.databaseUrl });
      try {
        await seedTurn3Rev12Session(env.prisma, 's_cart_1', { cropId: 'crop-c1', snapId: 'snap-c1' });
        await seedTurn3Rev12Session(env.prisma, 's_cart_2', { cropId: 'crop-c2', snapId: 'snap-c2' });
        const c1 = 's_cart_1_item_Tao';

        // Same candidate shortlisted twice -> 1 row
        await env.candidates.shortlistCandidate('s_cart_1', c1, { source: 'list' });
        await env.candidates.shortlistCandidate('s_cart_1', c1, { source: 'detail' });
        const afterDup = await env.prisma.sessionCartItem.count({ where: { sessionId: 's_cart_1' } });

        // New snapshot after turn creates a new candidateItemId for the same product Tao -> 2nd row allowed
        const t1 = (await env.turns.createTurn('s_cart_1', {
          message: '不要二手',
          operationId: `41010c10-0001-48a3-acd1-00000001${String(rep).padStart(4, '0')}`,
          expectedRevision: 12,
          cropId: 'crop-c1',
          sourceCandidateSnapshotId: 'snap-c1',
        })) as Record<string, any>;
        const newTaoCand = (t1.candidates.items as Array<{ candidateItemId: string; title: string }>).find(
          (i) => i.title === 'Tao',
        );
        await env.candidates.shortlistCandidate('s_cart_1', newTaoCand!.candidateItemId, { source: 'list' });
        const afterNewSnap = await env.prisma.sessionCartItem.count({ where: { sessionId: 's_cart_1' } });

        // Cross-session candidate -> rejected
        let crossErr = '';
        try {
          await env.candidates.shortlistCandidate('s_cart_2', c1, { source: 'cross' });
        } catch (err) {
          crossErr = errorCodeOf(err);
        }

        const passed = afterDup === 1 && afterNewSnap === 2 && crossErr === 'CANDIDATE_ITEM_NOT_FOUND';
        if (passed) passCount += 1;

        runs.push({
          runId: `B-cart-control-r${rep}`,
          case: 'B_cart_control',
          kind: 'control_boundary',
          rep,
          expected: { sameCandidateRows: 1, newSnapshotNewCandidateRows: 2, crossSessionError: 'CANDIDATE_ITEM_NOT_FOUND' },
          observed: { sameCandidateRows: afterDup, newSnapshotNewCandidateRows: afterNewSnap, crossSessionError: crossErr },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule['B_cart_control'] = { reps, passed: passCount, failed: reps - passCount };
  }

  // 5b. Late label / Re-crop / Empty Refine controls (10 runs)
  {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`late-${rep}`);
      const emptyRef = { value: false };
      const env = await bootExpBEnv({ databaseUrl: db.databaseUrl, emptySearchRef: emptyRef });
      try {
        const sid = `s_late_${rep}`;
        await seedTurn3Rev12Session(env.prisma, sid);

        // 1. User manually sets brand=Nike -> rev 12 -> 13
        const editNike = (await env.sessions.updateProductProfile(sid, {
          brand: 'Nike',
          expectedRevision: 12,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: 'snap-3',
        })) as Record<string, any>;

        // Late Adidas recognition arrives for crop-a -> must NOT overwrite Nike
        await (env.sessions as unknown as {
          writeDetailedProfileSnapshot: (s: string, p: Record<string, unknown>, r: Record<string, unknown>) => Promise<void>;
        }).writeDetailedProfileSnapshot(
          sid,
          { category: 'shoe', brand: 'Adidas', size: null, color: 'white', keywords: ['Adidas'], styleTags: [], sceneTags: [], confidence: 0.9, raw: {} },
          { detailedProfileStatus: 'ready', expectedCropId: 'crop-a' },
        );
        const afterLateEdit = await env.prisma.productProfileSnapshot.findUnique({ where: { sessionId: sid } });

        // 2. User explicitly clears brand -> rev 13 -> 14; late Adidas STILL cannot resurrect brand!
        const clearBrand = (await env.sessions.updateProductProfile(sid, {
          brand: null,
          expectedRevision: editNike.view.revision,
          cropId: editNike.view.cropId,
          sourceCandidateSnapshotId: editNike.view.candidateSnapshotId,
        })) as Record<string, any>;
        await (env.sessions as unknown as {
          writeDetailedProfileSnapshot: (s: string, p: Record<string, unknown>, r: Record<string, unknown>) => Promise<void>;
        }).writeDetailedProfileSnapshot(
          sid,
          { category: 'shoe', brand: 'Adidas', size: null, color: 'white', keywords: ['Adidas'], styleTags: [], sceneTags: [], confidence: 0.9, raw: {} },
          { detailedProfileStatus: 'ready', expectedCropId: 'crop-a' },
        );
        const afterLateClear = await env.prisma.productProfileSnapshot.findUnique({ where: { sessionId: sid } });

        // 3. Empty refinement: rev stays 14, candidateSnapshotId swaps, GET /candidates returns items=[]
        emptyRef.value = true;
        const emptyRefine = (await env.sessions.refineCandidates(sid, {
          expectedRevision: clearBrand.view.revision,
          cropId: clearBrand.view.cropId,
          sourceCandidateSnapshotId: clearBrand.view.candidateSnapshotId,
        })) as Record<string, any>;
        emptyRef.value = false;
        const emptyCands = await env.candidates.getCurrentCandidates(sid);

        // 4. Stale double-refine using pre-refine sourceCandidateSnapshotId -> 409 STALE_VIEW
        let staleRefineCode = '';
        try {
          await env.sessions.refineCandidates(sid, {
            expectedRevision: clearBrand.view.revision,
            cropId: clearBrand.view.cropId,
            sourceCandidateSnapshotId: clearBrand.view.candidateSnapshotId,
          });
        } catch (err) {
          staleRefineCode = errorCodeOf(err);
        }

        // 5. Re-crop advances rev 14 -> 15 and changes cropId; old crop-a recognition discarded
        const recrop = (await env.sessions.updateSubjectSelection(sid, {
          box: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 },
          expectedRevision: emptyRefine.view.revision,
          cropId: emptyRefine.view.cropId,
          sourceCandidateSnapshotId: emptyRefine.view.candidateSnapshotId,
        })) as Record<string, any>;

        const passed =
          afterLateEdit?.brand === 'Nike' &&
          afterLateClear?.brand === null &&
          emptyRefine.view.revision === 14 &&
          emptyCands.items.length === 0 &&
          emptyCands.candidateSnapshotId === emptyRefine.refine.candidateSnapshotId &&
          staleRefineCode === 'STALE_VIEW' &&
          recrop.view.revision === 15 &&
          recrop.view.cropId !== 'crop-a';
        if (passed) passCount += 1;

        runs.push({
          runId: `B-late-recrop-refine-r${rep}`,
          case: 'B_late_recrop_refine',
          kind: 'control_boundary',
          rep,
          expected: {
            brandAfterManualAndLate: 'Nike',
            brandAfterClearAndLate: null,
            emptyRefineRevision: 14,
            emptyRefineItems: 0,
            staleRefineCode: 'STALE_VIEW',
            recropRevision: 15,
          },
          observed: {
            brandAfterManualAndLate: afterLateEdit?.brand ?? null,
            brandAfterClearAndLate: afterLateClear?.brand ?? null,
            emptyRefineRevision: emptyRefine.view.revision,
            emptyRefineItems: emptyCands.items.length,
            staleRefineCode,
            recropRevision: recrop.view.revision,
            recropCropIdChanged: recrop.view.cropId !== 'crop-a',
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule['B_late_recrop_refine'] = { reps, passed: passCount, failed: reps - passCount };
  }

  // 5c. Rollback RowVersion Guard + Price-Only Vector Reuse + p.6 Quote Expiry Boundaries (10 runs)
  {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`rbq-${rep}`);
      const env = await bootExpBEnv({ databaseUrl: db.databaseUrl });
      try {
        // Rollback manual-edit protection (160 -> 150) & price-only embedding reuse
        await env.prisma.productImportBatch.create({
          data: { id: 'b1', batchSource: 'b1', status: 'completed', totalCount: 1, succeededCount: 1 },
        });
        await env.prisma.product.create({
          data: {
            id: 'prod_rb', importBatchId: 'b1', platform: 'taobao', title: 'RB Shoe',
            priceAmount: '160', currency: 'CNY', stockStatus: 'in_stock', shopName: 's',
            shopType: 'official', productUrl: 'https://example.invalid/rb', tagStatus: 'verified',
            brand: 'Nike', category: 'shoe', keywordsJson: '["nike"]', normalizedTagsJson: '{}',
            rawPayloadJson: '{}', tagConfidence: 0.95, rowVersion: 2,
          },
        });
        await env.prisma.productImageEmbedding.create({
          data: {
            id: 'emb_rb', productId: 'prod_rb', imageRole: 'main', embeddingKind: 'multimodal',
            provider: 'test_stub', modelName: 'test-v1', dimension: 4,
            vectorJson: '[0.9,0.1,0.1,0.1]', vectorHash: 'vh_rb', qualityScore: 0.95,
          },
        });
        await env.prisma.productImportChange.create({
          data: {
            id: 'chg_rb', batchId: 'b1', productId: 'prod_rb', action: 'updated',
            afterRowVersion: 2, beforeJson: '{}', afterJson: '{}',
          },
        });
        const embedsBefore = env.embedSpy.callCount;
        await env.pool.updateProduct('prod_rb', { priceAmount: '150' });
        const embedsAfter = env.embedSpy.callCount;
        let rollbackRejected = false;
        try {
          await env.pool.rollbackImportBatch('b1');
        } catch {
          rollbackRejected = true;
        }
        const priceAfter = (await env.prisma.product.findUnique({ where: { id: 'prod_rb' } }))?.priceAmount;

        // Quote freshness boundary (15 min exact expiry + late lower price non-revival + 2s handoff cap)
        const t0 = Date.parse('2026-12-29T10:00:00.000Z');
        const qKey: OfferScopeKey = {
          productId: 'prod_rb', sellerId: 'seller_1', skuId: 'sku_42',
          currency: 'CNY', deliveryContext: 'CN-SH',
        };
        await env.quotes.ingestObservation({
          ...qKey, source: 's1', eventId: 'e1', productPriceFen: 15000, shippingFen: 500,
          stockStatus: 'in_stock', observedPriceAt: new Date(t0), observedStockAt: new Date(t0),
        });
        const atBeforeExp = await env.quotes.evaluateOffer(qKey, { nowMs: t0 + REGULAR_QUOTE_WINDOW_MS - 1 });
        const atExactExp = await env.quotes.evaluateOffer(qKey, { nowMs: t0 + REGULAR_QUOTE_WINDOW_MS });
        const atHandoffExact = await env.quotes.evaluateOffer(qKey, {
          context: 'handoff',
          nowMs: t0 + HANDOFF_QUOTE_WINDOW_MS,
        });

        const oosKey: OfferScopeKey = { ...qKey, sellerId: 'seller_oos' };
        await env.quotes.ingestObservation({
          ...oosKey, source: 's1', eventId: 'e_oos', productPriceFen: 15000, shippingFen: 0,
          stockStatus: 'out_of_stock', observedPriceAt: new Date(t0 + 20_000), observedStockAt: new Date(t0 + 20_000),
          collectedAt: new Date(t0 + 20_000),
        });
        await env.quotes.ingestObservation({
          ...oosKey, source: 's1', eventId: 'e_late_low', productPriceFen: 12000, shippingFen: 0,
          stockStatus: 'in_stock', observedPriceAt: new Date(t0 + 5_000), observedStockAt: new Date(t0 + 5_000),
          collectedAt: new Date(t0 + 30_000),
        });
        const oosEval = await env.quotes.evaluateOffer(oosKey, { nowMs: t0 + 35_000 });

        const passed =
          rollbackRejected &&
          priceAfter === '150' &&
          embedsAfter === embedsBefore &&
          atBeforeExp.eligibleForComparison === true &&
          atExactExp.expired === true &&
          atExactExp.eligibleForComparison === false &&
          atHandoffExact.expired === true &&
          oosEval.stockStatus === 'out_of_stock' &&
          oosEval.historyCount === 2 &&
          oosEval.eligibleForComparison === false;
        if (passed) passCount += 1;

        runs.push({
          runId: `B-rollback-quote-r${rep}`,
          case: 'B_rollback_and_quote',
          kind: 'control_boundary',
          rep,
          expected: {
            rollbackRejected: true,
            preservedPrice: '150',
            vectorRecomputations: 0,
            regularExactExpiryRejected: true,
            handoffExactExpiryRejected: true,
            lateLowerPriceDoesNotReviveOos: true,
          },
          observed: {
            rollbackRejected,
            preservedPrice: priceAfter,
            vectorRecomputations: embedsAfter - embedsBefore,
            regularExactExpiryRejected: atExactExp.expired && !atExactExp.eligibleForComparison,
            handoffExactExpiryRejected: atHandoffExact.expired && !atHandoffExact.eligibleForComparison,
            lateLowerPriceDoesNotReviveOos:
              oosEval.stockStatus === 'out_of_stock' && oosEval.historyCount === 2,
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });
      } finally {
        await env.mod.close();
        db.cleanup();
      }
    }
    summaryByCaseSchedule['B_rollback_and_quote'] = { reps, passed: passCount, failed: reps - passCount };
  }

  // Record pre-fix baseline controls (measured against pristine fae9691 before edits)
  const baselineDefectControls = options.baselineProbeEvidence ?? {};
  if (baselineDefectControls.baseline_old_B1) {
    runs.push({
      runId: 'B1-baseline-old-fae9691',
      case: 'B1',
      kind: 'baseline_control',
      policy: 'OldTurnsService',
      schedule: 'pre_fix_concurrent_turn4',
      expected: { duplicateTurn4: false, lostUpdate: false },
      observed: baselineDefectControls.baseline_old_B1,
      status: 'fail',
      durationMs: 0,
      notes: 'Captured on pristine baseline fae9691 before fixes: duplicate turnIndex=4 and silent lost filter reproduced.',
    });
  }
  if (baselineDefectControls.baseline_old_B4) {
    runs.push({
      runId: 'B4-baseline-old-fae9691',
      case: 'B4',
      kind: 'baseline_control',
      policy: 'OldTurnsService',
      schedule: 'pre_fix_mid_write_failure',
      expected: { orphanUserMessagesCount: 0 },
      observed: baselineDefectControls.baseline_old_B4,
      status: 'fail',
      durationMs: 0,
      notes: 'Captured on pristine baseline fae9691 before fixes: pre-transaction user message leaked as orphan row.',
    });
  }

  return {
    runs,
    summaryByCaseSchedule,
    baselineDefectControls,
  };
}
