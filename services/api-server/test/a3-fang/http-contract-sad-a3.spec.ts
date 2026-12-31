import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../../src/app.module';
import { ApiExceptionFilter } from '../../src/common/filters/api-exception.filter';
import { PrismaService } from '../../src/persistence/prisma/prisma.service';
import { CONVERSATION_INTENT_ADAPTER } from '../../src/modules/turns/application/conversation-intent-adapter.interface';
import { SEARCH_PROVIDER } from '../../src/adapters/search-provider/search-provider.interface';
import { SEARCH_QUERY_EMBEDDING_ADAPTER } from '../../src/modules/product-pool/application/search-query-embedding-adapter.interface';
import { SESSION_PRODUCT_PROFILE_ADAPTER } from '../../src/modules/sessions/application/session-product-profile-adapter.interface';
import { QUERY_IMAGE_CONTENT_ADAPTER } from '../../src/modules/sessions/application/query-image-content-adapter.interface';
import { EMBEDDING_PROVIDER } from '../../src/modules/product-pool/application/embedding.constants';
import { OBJECT_STORAGE_ADAPTER } from '../../src/adapters/storage/storage.constants';
import { TurnsService } from '../../src/modules/turns/application/turns.service';
import { SessionsService } from '../../src/modules/sessions/application/sessions.service';

const examples = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/examples.json'), 'utf8'),
);

const API_DIR = path.resolve(__dirname, '../..');

function createTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soleai-fang-http-'));
  const dbPath = path.join(dir, 'http-contract.db');
  execFileSync('sqlite3', [dbPath], {
    input: fs.readFileSync(
      path.join(API_DIR, 'prisma/migrations/000001_init/migration.sql'),
      'utf8',
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  execFileSync('node', [path.join(API_DIR, 'prisma/patch-sqlite-schema.mjs')], {
    cwd: API_DIR,
    env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return dbPath;
}

describe('SAD-A3 v1 HTTP Contract & Concurrency Verification', () => {
  let dbPath: string;
  let app: INestApplication;
  let prisma: PrismaService;
  let turnsService: TurnsService;
  let sessionsService: SessionsService;
  let emptySearchMode = false;

  const syntheticCatalog = [
    { id: 'X', platform: 'xianyu', price: '179' },
    { id: 'Tao', platform: 'taobao', price: '189' },
    { id: 'Mall', platform: 'tmall', price: '219' },
  ];

  beforeAll(async () => {
    dbPath = createTempDb();
    process.env.DATABASE_URL = `file:${dbPath}`;
    process.env.A3_CACHE_MODE = 'm1';
    process.env.VISUAL_VERIFY_MAX_CANDIDATES = '0';

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CONVERSATION_INTENT_ADAPTER)
      .useValue({
        parseTurn: async (ctx: { latestUserMessage: string }) => {
          const msg = ctx.latestUserMessage;
          if (msg.includes('不要二手')) {
            return {
              intent: 'refine_filter',
              confidence: 0.95,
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
              confidence: 0.95,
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
              confidence: 0.95,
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
            assistantMessage: '好的，收到。',
            raw: {},
          };
        },
      })
      .overrideProvider(SEARCH_PROVIDER)
      .useValue({
        searchShoes: async (input: { filters?: Record<string, unknown> }) => {
          if (emptySearchMode) return [];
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
          return syntheticCatalog
            .filter((p) => {
              if (excl.has(p.platform)) return false;
              if (incl.size > 0 && !incl.has(p.platform)) return false;
              if (max !== null && Number(p.price) > max) return false;
              return true;
            })
            .map((p) => ({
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
        embedImage: async () => ({
          provider: 'test_stub',
          modelName: 'test-v1',
          dimension: 4,
          vector: [0.5, 0.5, 0.5, 0.5],
          vectorHash: 'vh_test',
        }),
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

    app = mod.createNestApplication();
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();

    prisma = mod.get(PrismaService);
    turnsService = mod.get(TurnsService);
    sessionsService = mod.get(SessionsService);
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  });

  async function seedBaseSession(sessionId: string, userId: string | null = null) {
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
        userId,
        status: 'ready',
        stage: 'candidate_ready',
        entrySource: 'http_contract_test',
        categoryHint: 'shoe',
        currentTurnIndex: 3,
        revision: 12,
        activeCropId: 'crop-a',
        activeCandidateSnapshotId: 'snap-3',
        degraded: false,
        profileSnapshot: {
          create: {
            id: `prof_${sessionId}`,
            category: 'shoe',
            keywordsJson: '["shoe"]',
            rawJson: JSON.stringify({ detailedProfileStatus: 'ready', sourceCropId: 'crop-a' }),
          },
        },
        queryImagePreprocessSnapshots: {
          create: {
            id: 'crop-a',
            assetId,
            selectionSource: 'user_initial',
            status: 'ready',
            embeddingVectorJson: JSON.stringify([0.5, 0.5, 0.5, 0.5]),
            cropImageRefJson: JSON.stringify({ publicUrl: 'https://example.invalid/crop-a.jpg' }),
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
            id: 'snap-3',
            turnIndex: 3,
            degraded: false,
            appliedFilterJson: '{}',
            items: {
              create: syntheticCatalog.map((p, idx) => ({
                id: `${sessionId}_c_${p.id}`,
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

  it('matches shared/examples.json end-to-end over real HTTP (turns A, B 409 STALE_VIEW, B2, replay, B3 409 OPERATION_ID_REUSED, 400 partial, 503 WRITE_BUSY)', async () => {
    await seedBaseSession('s-a3');

    // GET session & GET candidates return identical consistent view
    const getSess = await request(app.getHttpServer())
      .get('/api/v1/sessions/s-a3')
      .expect(200);
    const getCands = await request(app.getHttpServer())
      .get('/api/v1/sessions/s-a3/candidates')
      .expect(200);
    expect(getSess.body.data.view).toEqual(examples.turns.baseView);
    expect(getCands.body.data.view).toEqual(examples.turns.baseView);

    // Exercise an actual INSERT failure after writing the new turn, before its receipt.
    // Remove the trigger, then retry the same operation through the normal HTTP route.
    await prisma.$executeRawUnsafe("CREATE TRIGGER reject_cursor BEFORE INSERT ON CandidatePaginationCursor BEGIN SELECT RAISE(ABORT,'test cursor failure'); END");
    try {
      const failed = await request(app.getHttpServer())
        .post('/api/v1/sessions/s-a3/turns').send(examples.turns.A.request);
      expect(failed.status).toBeGreaterThanOrEqual(500);
      const after = await prisma.querySession.findUniqueOrThrow({where:{id:'s-a3'}});
      expect([after.revision, after.currentTurnIndex, after.activeCandidateSnapshotId]).toEqual([12, 3, 'snap-3']);
      expect(await prisma.sessionOperationReceipt.count({where:{sessionId:'s-a3'}})).toBe(0);
      expect(await prisma.candidateSnapshot.count({where:{sessionId:'s-a3'}})).toBe(1);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER reject_cursor');
    }
    // 1. Turn A commits rev 12 -> 13, turn 4, [Tao, Mall]
    const resA = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send(examples.turns.A.request)
      .expect(201);
    expect(resA.body.success).toBe(true);
    expect(await prisma.candidatePaginationCursor.count({where:{candidateSnapshotId:resA.body.data.view.candidateSnapshotId}})).toBe(1);
    console.log('CURSOR_ROLLBACK old=12 retry=13 cursors=1');
    expect(resA.body.data.view.revision).toBe(13);
    expect(resA.body.data.view.cropId).toBe('crop-a');
    expect(resA.body.data.operationId).toBe(examples.turns.A.request.operationId);
    expect(resA.body.data.replayed).toBe(false);
    expect(resA.body.data.turn.turnIndex).toBe(4);
    expect(resA.body.data.effectiveFilter.platformsExclude).toEqual(['xianyu']);
    expect(resA.body.data.effectiveFilter.priceMax).toBeNull();
    const snap4Id = resA.body.data.view.candidateSnapshotId;
    expect(resA.body.data.candidates.candidateSnapshotId).toBe(snap4Id);
    expect(resA.body.data.candidates.items.map((i: { title: string }) => i.title)).toEqual([
      'Tao',
      'Mall',
    ]);

    // 2. Turn B based on stale rev 12 -> HTTP 409 STALE_VIEW with currentView (rev 13, snap4)
    const resB = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send(examples.turns.B.request)
      .expect(409);
    expect(resB.body.success).toBe(false);
    expect(resB.body.error.code).toBe('STALE_VIEW');
    expect(resB.body.error.message).toBe('STALE_VIEW');
    expect(resB.body.error.details.currentView).toEqual({
      sessionId: 's-a3',
      revision: 13,
      cropId: 'crop-a',
      candidateSnapshotId: snap4Id,
    });

    // 3. Turn B2 with fresh rev 13 + snap4 + new operationId -> rev 14, turn 5, [Tao]
    const resB2 = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send({
        ...examples.turns.B2.request,
        sourceCandidateSnapshotId: snap4Id,
      })
      .expect(201);
    expect(resB2.body.data.view.revision).toBe(14);
    expect(resB2.body.data.turn.turnIndex).toBe(5);
    expect(resB2.body.data.effectiveFilter.platformsExclude).toEqual(['xianyu']);
    expect(String(resB2.body.data.effectiveFilter.priceMax)).toBe('200');
    const snap5Id = resB2.body.data.view.candidateSnapshotId;
    expect(resB2.body.data.candidates.items.map((i: { title: string }) => i.title)).toEqual(['Tao']);

    // 4. Retry A after B2 -> HTTP 201 replayed:true with ORIGINAL rev 13 & snap4 ([Tao, Mall]),
    //    while DB stays at rev 14 & snap5!
    const resReplay = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send(examples.turns.retryAfterB2.request)
      .expect(201);
    expect(resReplay.body.data.replayed).toBe(true);
    expect(resReplay.body.data.view).toEqual({
      sessionId: 's-a3',
      revision: 13,
      cropId: 'crop-a',
      candidateSnapshotId: snap4Id,
    });
    expect(resReplay.body.data.turn.turnIndex).toBe(4);
    expect(resReplay.body.data.candidates.candidateSnapshotId).toBe(snap4Id);
    expect(resReplay.body.data.candidates.items.map((i: { title: string }) => i.title)).toEqual([
      'Tao',
      'Mall',
    ]);

    const afterReplaySession = await request(app.getHttpServer())
      .get('/api/v1/sessions/s-a3')
      .expect(200);
    expect(afterReplaySession.body.data.view).toEqual({
      sessionId: 's-a3',
      revision: 14,
      cropId: 'crop-a',
      candidateSnapshotId: snap5Id,
    });

    // 5. Same operationId with changed payload -> HTTP 409 OPERATION_ID_REUSED
    const resChanged = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send(examples.turns.changedPayload.request)
      .expect(409);
    expect(resChanged.body.error.code).toBe('OPERATION_ID_REUSED');
    expect(resChanged.body.error.details).toEqual({});

    // 6. Partial control fields -> HTTP 400 INVALID_OPERATION_CONTEXT
    const resPartial = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send(examples.turns.partial.request)
      .expect(400);
    expect(resPartial.body.error.code).toBe('INVALID_OPERATION_CONTEXT');
    expect(resPartial.body.error.details).toEqual({});

    // Empty string operationId / cropId -> HTTP 400 INVALID_OPERATION_CONTEXT
    const resEmpty = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send({
        message: '不要二手',
        operationId: '',
        expectedRevision: 14,
        cropId: 'crop-a',
        sourceCandidateSnapshotId: snap5Id,
      })
      .expect(400);
    expect(resEmpty.body.error.code).toBe('INVALID_OPERATION_CONTEXT');

    // 7. Legacy request (all control fields omitted) succeeds and advances revision 14 -> 15
    const resLegacy = await request(app.getHttpServer())
      .post('/api/v1/sessions/s-a3/turns')
      .send({ message: '好的谢谢' })
      .expect(201);
    expect(resLegacy.body.data.view.revision).toBe(15);
    expect(resLegacy.body.data.replayed).toBe(false);

    // 8. WRITE_BUSY -> HTTP 503 with error.code === 'WRITE_BUSY'
    const txSpy = jest
      .spyOn(prisma, '$transaction')
      .mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));
    try {
      const resBusy = await request(app.getHttpServer())
        .post('/api/v1/sessions/s-a3/turns')
        .send({
          message: '只看天猫',
          operationId: '41010a10-502f-48a3-acd1-2f4ceaa42199',
          expectedRevision: 15,
          cropId: 'crop-a',
          sourceCandidateSnapshotId: snap5Id,
        })
        .expect(503);
      expect(resBusy.body.error.code).toBe('WRITE_BUSY');
      expect(resBusy.body.error.details).toEqual({});
    } finally {
      txSpy.mockRestore();
    }
  });

  it('enforces refinement view contract (pending/failed/ready/empty/stale) and profile explicit edit guards over HTTP', async () => {
    const sessId = 's-refine';
    await prisma.imageAsset.create({
      data: {
        id: 'asset_ref',
        assetGroupId: 'ag_ref',
        variantType: 'demo_asset',
        bucketGroup: 'demo',
        objectKey: 'ref.jpg',
        uploadStatus: 'registered',
      },
    });
    await prisma.querySession.create({
      data: {
        id: sessId,
        assetId: 'asset_ref',
        status: 'ready',
        stage: 'candidate_ready',
        entrySource: 'test',
        categoryHint: 'shoe',
        currentTurnIndex: 3,
        revision: 12,
        activeCropId: 'crop-ref',
        activeCandidateSnapshotId: 'snap-ref-3',
        degraded: false,
        profileSnapshot: {
          create: {
            id: 'prof_ref',
            category: 'shoe',
            brand: null,
            keywordsJson: '["shoe"]',
            rawJson: JSON.stringify({ detailedProfileStatus: 'pending', sourceCropId: 'crop-ref' }),
          },
        },
        queryImagePreprocessSnapshots: {
          create: {
            id: 'crop-ref',
            assetId: 'asset_ref',
            selectionSource: 'user_initial',
            status: 'ready',
            embeddingVectorJson: JSON.stringify([0.5, 0.5, 0.5, 0.5]),
            cropImageRefJson: JSON.stringify({ publicUrl: 'https://example.invalid/crop.jpg' }),
          },
        },
        filterSnapshots: {
          create: { id: 'flt_ref', turnIndex: 3, rawJson: '{}' },
        },
        candidateSnapshots: {
          create: {
            id: 'snap-ref-3',
            turnIndex: 3,
            degraded: false,
            appliedFilterJson: '{}',
            items: {
              create: [
                { id: 'ref_item_1', title: 'Tao', platformName: 'taobao', amount: '189', stockStatus: 'in_stock', rank: 1 },
              ],
            },
          },
        },
      },
    });

    const baseReq = {
      expectedRevision: 12,
      cropId: 'crop-ref',
      sourceCandidateSnapshotId: 'snap-ref-3',
    };

    // tag_pending -> keeps rev 12 and snap-ref-3
    const pendingRes = await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessId}/candidates/refine`)
      .send(baseReq)
      .expect(201);
    expect(pendingRes.body.data.refine.status).toBe('tag_pending');
    expect(pendingRes.body.data.view.revision).toBe(12);
    expect(pendingRes.body.data.view.candidateSnapshotId).toBe('snap-ref-3');

    // tag_failed -> keeps rev 12 and snap-ref-3
    await prisma.productProfileSnapshot.update({
      where: { sessionId: sessId },
      data: { rawJson: JSON.stringify({ detailedProfileStatus: 'failed', sourceCropId: 'crop-ref' }) },
    });
    const failedRes = await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessId}/candidates/refine`)
      .send(baseReq)
      .expect(201);
    expect(failedRes.body.data.refine.status).toBe('tag_failed');
    expect(failedRes.body.data.view.revision).toBe(12);

    // ready with empty result -> keeps rev 12, swaps candidateSnapshotId, GET /candidates returns empty items!
    await prisma.productProfileSnapshot.update({
      where: { sessionId: sessId },
      data: { rawJson: JSON.stringify({ detailedProfileStatus: 'ready', sourceCropId: 'crop-ref' }) },
    });
    emptySearchMode = true;
    const emptyRefRes = await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessId}/candidates/refine`)
      .send(baseReq)
      .expect(201);
    emptySearchMode = false;
    const emptySnapId = emptyRefRes.body.data.refine.candidateSnapshotId;
    expect(emptySnapId).toBeTruthy();
    expect(emptySnapId).not.toBe('snap-ref-3');
    expect(emptyRefRes.body.data.view.revision).toBe(12);

    const getEmptyCands = await request(app.getHttpServer())
      .get(`/api/v1/sessions/${sessId}/candidates`)
      .expect(200);
    expect(getEmptyCands.body.data.view.candidateSnapshotId).toBe(emptySnapId);
    expect(getEmptyCands.body.data.items).toEqual([]);

    // Re-running refine with old sourceCandidateSnapshotId 'snap-ref-3' -> 409 STALE_VIEW!
    const staleRefine = await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessId}/candidates/refine`)
      .send(baseReq)
      .expect(409);
    expect(staleRefine.body.error.code).toBe('STALE_VIEW');

    // PATCH /profile explicitly clears brand -> advances rev 12 -> 13, late Adidas recognition cannot resurrect brand!
    const patchRes = await request(app.getHttpServer())
      .patch(`/api/v1/sessions/${sessId}/profile`)
      .send({
        brand: null,
        expectedRevision: 12,
        cropId: 'crop-ref',
        sourceCandidateSnapshotId: emptySnapId,
      })
      .expect(200);
    expect(patchRes.body.data.view.revision).toBe(13);
    expect(patchRes.body.data.productProfile.brand).toBeNull();

    // Simulate late recognition arrival for crop-ref with brand='Adidas'
    await (sessionsService as unknown as {
      writeDetailedProfileSnapshot: (
        sid: string,
        profile: Record<string, unknown>,
        patch: Record<string, unknown>,
      ) => Promise<void>;
    }).writeDetailedProfileSnapshot(
      sessId,
      {
        category: 'shoe',
        brand: 'Adidas',
        size: null,
        color: 'white',
        keywords: ['Adidas'],
        styleTags: [],
        sceneTags: [],
        confidence: 0.92,
        raw: {},
      },
      { detailedProfileStatus: 'ready', expectedCropId: 'crop-ref' },
    );

    const afterLate = await request(app.getHttpServer())
      .get(`/api/v1/sessions/${sessId}`)
      .expect(200);
    expect(afterLate.body.data.productProfile.brand).toBeNull();

    // POST /subject-selection advances rev 13 -> 14 and updates cropId; stale rev 12 rejected with 409 STALE_VIEW
    const patchSnapId = patchRes.body.data.view.candidateSnapshotId;
    const staleSubject = await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessId}/subject-selection`)
      .send({
        box: { x: 0.1, y: 0.1, width: 0.7, height: 0.7 },
        expectedRevision: 12,
        cropId: 'crop-ref',
        sourceCandidateSnapshotId: patchSnapId,
      })
      .expect(409);
    expect(staleSubject.body.error.code).toBe('STALE_VIEW');

    const freshSubject = await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessId}/subject-selection`)
      .send({
        box: { x: 0.1, y: 0.1, width: 0.7, height: 0.7 },
        expectedRevision: 13,
        cropId: 'crop-ref',
        sourceCandidateSnapshotId: patchSnapId,
      })
      .expect(201);
    expect(freshSubject.body.data.view.revision).toBe(14);
    expect(freshSubject.body.data.view.cropId).not.toBe('crop-ref');
  });

  it('enforces session ownership across endpoints and cart isolation controls', async () => {
    const regA = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: 'user-a@example.test', password: 'password123', displayName: 'User A' })
      .expect(201);
    const regB = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: 'user-b@example.test', password: 'password123', displayName: 'User B' })
      .expect(201);
    const tokenA = regA.body.data.accessToken;
    const tokenB = regB.body.data.accessToken;

    const createA = await request(app.getHttpServer())
      .post('/api/v1/sessions/text')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ message: '想买一双200元以内的白色运动鞋' })
      .expect(201);
    const sessA = createA.body.data.view.sessionId;
    expect(createA.body.data.view.revision).toBe(0);
    expect(createA.body.data.view.cropId).toBeNull();

    // User B is blocked on GET session, GET candidates, POST turns (403, no currentView leaked)
    const deniedSess = await request(app.getHttpServer())
      .get(`/api/v1/sessions/${sessA}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);
    expect(deniedSess.body.error.code).toBe('SESSION_ACCESS_DENIED');
    expect(deniedSess.body.error.details).toEqual({});

    await request(app.getHttpServer())
      .get(`/api/v1/sessions/${sessA}/candidates`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessA}/turns`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ message: '不要二手' })
      .expect(403);

    // Cart controls: same candidate twice -> 1 row; cross-session candidate -> 404
    const candsA = await request(app.getHttpServer())
      .get(`/api/v1/sessions/${sessA}/candidates`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const candA1 = candsA.body.data.items[0].candidateItemId;

    await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessA}/candidates/${candA1}/shortlist`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ source: 'list' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessA}/candidates/${candA1}/shortlist`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ source: 'detail' })
      .expect(201);

    const cartRows = await prisma.sessionCartItem.findMany({ where: { sessionId: sessA } });
    expect(cartRows).toHaveLength(1);

    // Create second session for User B and try adding sessA's candidate to sessB -> 404
    const createB = await request(app.getHttpServer())
      .post('/api/v1/sessions/text')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ message: '想买一双运动鞋' })
      .expect(201);
    const sessB = createB.body.data.view.sessionId;
    await request(app.getHttpServer())
      .post(`/api/v1/sessions/${sessB}/candidates/${candA1}/shortlist`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ source: 'cross' })
      .expect(404);
  });
});
