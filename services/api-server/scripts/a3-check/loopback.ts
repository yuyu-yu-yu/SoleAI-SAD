import { startSeller,seedHandoff } from './seller-fixture';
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

import { seedSyntheticShoeProducts } from '../a3-fang/common-harness';
import { MODEL_ADAPTER } from '../../src/adapters/model/model-adapter.interface';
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

async function main() {
  const audit = process.argv.includes('--publication');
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


    dbPath = createTempDb();
    process.env.DATABASE_URL = `file:${dbPath}`;
    process.env.A3_CACHE_MODE = process.env.A3_REDIS_URL ? 'r1' : 'm1';
    process.env.EMBEDDING_DIMENSION = '4';
    process.env.PRODUCT_POOL_RESUME_IMPORT_ON_START = 'false';
    delete process.env.A3_SELLER_QUOTE_URL;
    process.env.VISUAL_VERIFY_MAX_CANDIDATES = '0';

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MODEL_ADAPTER)
      .useValue({ parseConversationTurn: async () => { throw new Error('Offline test: no remote model'); } })
      .overrideProvider(SEARCH_QUERY_EMBEDDING_ADAPTER)
      .useValue({ buildQueryEmbedding: async () => [0.9, 0.1, 0.1, 0.1] })
      .overrideProvider(SESSION_PRODUCT_PROFILE_ADAPTER)
      .useValue({
        identifyProductProfile: async () => ({
          category: 'shoe',
          brand: audit ? 'Nike' : 'Adidas',
          modelLine: audit ? 'Air Force 1' : 'Samba',
          colorFamily: 'white',
          colorway: 'white',
          shoeType: 'lifestyle',
          size: null,
          color: 'white',
          keywords: [audit ? 'Nike' : 'Adidas', 'white'],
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
          vector: [0.9, 0.1, 0.1, 0.1],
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
    const seller=await startSeller(prisma);
    turnsService = mod.get(TurnsService);
    sessionsService = mod.get(SessionsService);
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
        activeCropId: 'crop-'+sessionId,
        activeCandidateSnapshotId: 'snap-'+sessionId,
        degraded: false,
        profileSnapshot: {
          create: {
            id: `prof_${sessionId}`,
            category: 'shoe',
            keywordsJson: '["shoe"]',
            rawJson: JSON.stringify({ detailedProfileStatus: 'ready', sourceCropId: 'crop-'+sessionId }),
          },
        },
        queryImagePreprocessSnapshots: {
          create: {
            id: 'crop-'+sessionId,
            assetId,
            selectionSource: 'user_initial',
            status: 'ready',
            embeddingVectorJson: JSON.stringify([0.9, 0.1, 0.1, 0.1]),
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
            id: 'snap-'+sessionId,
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


  await seedSyntheticShoeProducts(prisma,syntheticCatalog);
  for (const emb of await prisma.productImageEmbedding.findMany()) {
    await prisma.productImageEmbedding.create({data: {...emb,id: 'visual_'+emb.id, embeddingKind:'visual'}});
  }
  if (audit) {
    try {
      const { checkPublication } = await import('./publication');
      await checkPublication({ mod, prisma, sessionsService, seedBaseSession });
    } finally {
      seller.close();
      await app.close();
      fs.rmSync(path.dirname(dbPath), {recursive:true,force:true});
    }
    return;
  }
  for(const id of ['s-node','s-dart','s-race','s-brand','s-crop']) await seedBaseSession(id);
  // Force a crop change between the guard read and the snapshot write. Use a
  // real second transaction and return the unmodified result from Prisma.
  const sid='s-crop';
  const oldCrop='crop-'+sid, newCrop='recrop-'+sid;
  const snap = prisma.productProfileSnapshot;
  const realRead = snap.findUnique.bind(snap);
  let switched = false;
  const switchCrop = async () => {
    await prisma.$transaction(async tx => {
      await tx.queryImagePreprocessSnapshot.create({data:{
        id:newCrop, assetId:'asset_'+sid,sessionId:sid,selectionSource:'user_recrop',status:'ready'
      }});
      await tx.querySession.update({where:{id:sid},data:{activeCropId:newCrop,revision:{increment:1}}});
      await tx.productProfileSnapshot.update({where:{sessionId:sid},data:{
        brand:'Nike',rawJson:JSON.stringify({sourceCropId:newCrop,userEdited:true,detailedProfileStatus:'ready'})
      }});
    });
    switched = true;
  };
  const profile = {category:'shoe',brand:'Adidas',keywords:['Adidas'],styleTags:[],sceneTags:[],confidence:0.9,raw:{}};
  const writeOld = () => (sessionsService as any).writeDetailedProfileSnapshot(sid,profile,
    {expectedCropId:oldCrop,sourceCropId:oldCrop,detailedProfileStatus:'ready'});
  const readState = async (stage:string) => {
    const row = await realRead({where:{sessionId:sid}});
    const session = await prisma.querySession.findUniqueOrThrow({where:{id:sid}});
    const raw=JSON.parse(row!.rawJson!);
    console.log('CROP_TEST='+JSON.stringify({stage,switched,active:session.activeCropId,revision:session.revision,brand:row!.brand,source:raw.sourceCropId,userEdited:raw.userEdited===true,status:raw.detailedProfileStatus}));
  };
  const originalRead = snap.findUnique;
  (snap as any).findUnique = async (args:any) => {
    const result = await realRead(args);
    if (!switched && args.where.sessionId === sid) {
      await switchCrop();
      await readState('after new crop, before old write');
    }
    return result;
  };
  try { await writeOld(); } finally { (snap as any).findUnique = originalRead; }
  await readState('after old write');
  if (!switched) throw new Error('Barrier did not fire');
  await snap.update({where:{sessionId:sid},data:{brand:'Nike',rawJson:JSON.stringify({sourceCropId:newCrop,userEdited:true,detailedProfileStatus:'ready'})}});
  await writeOld();
  await readState('control: switch before guard');
  const adapter = mod.get(SESSION_PRODUCT_PROFILE_ADAPTER);
  const originalIdentify=adapter.identifyProductProfile;
  let injected=false;
  adapter.identifyProductProfile=async () => { injected=true; throw new Error('old-crop-replay'); };
  try {
    await (sessionsService as any).runDetailedProfileJob({
      sessionId:sid,expectedCropId:oldCrop,asset:{id:'asset_'+sid,bucketGroup:'demo',objectKey:'old.jpg'},
      categoryHint:'shoe',queryImageUrl:'https://example.invalid/crop-a.jpg'
    });
  } finally { adapter.identifyProductProfile=originalIdentify; }
  if (!injected) throw new Error('Model error not triggered');
  await readState('old job failed after crop change');
  // Positive control: the same write must publish on an unchanged crop.
  const sameSid='s-current';
  await seedBaseSession(sameSid);
  const sameCrop='crop-'+sameSid;
  await (sessionsService as any).writeDetailedProfileSnapshot(sameSid,profile,
    {expectedCropId:sameCrop,sourceCropId:sameCrop,detailedProfileStatus:'ready'});
  const same=await realRead({where:{sessionId:sameSid}});
  if(same?.brand!=='Adidas') throw new Error('Suppressed current crop');
  console.log('CROP_TEST='+JSON.stringify({stage:'positive control: unchanged crop',brand:same.brand}));
  await prisma.querySession.update({where:{id:sameSid},data:{activeCropId:null,stage:'preprocessing',currentTurnIndex:0}});
  await (sessionsService as any).writeDetailedProfileSnapshot(sameSid,{...profile,brand:'Initial'},
    {expectedCropId:sameCrop,sourceCropId:sameCrop,detailedProfileStatus:'ready'});
  const initial=await realRead({where:{sessionId:sameSid}});
  if(initial?.brand!=='Initial') throw new Error('Suppressed initial crop');
  console.log('CROP_TEST='+JSON.stringify({stage:'positive control: initial preprocessing',brand:initial.brand}));
  await seedBaseSession('s-quote');
  await prisma.user.create({data:{id:'private-owner',email:'owner@example.invalid'}});
  await seedBaseSession('s-private','private-owner');
  await seedHandoff(prisma);
  for(let i=0;i<33;i++) await seedBaseSession('s-clock-'+i);
  await app.listen(0,'127.0.0.1');
  console.log('CHECK_URL='+await app.getUrl());
  console.log('CHECK_DB='+dbPath);
  const stop=async()=>{
    seller.close();
    await app.close();
    fs.rmSync(path.dirname(dbPath), {recursive:true,force:true});
    process.exit(0);
  };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
  setTimeout(stop, 720000).unref();
}
main().then(()=>{ if(process.argv.includes("--publication")) process.exit(0); }).catch(err=>{console.error(err); process.exit(1);});
