import { strict as assert } from "node:assert";
import { seedHandoff } from "./seller-fixture";
import { ProductPoolService } from "../../src/modules/product-pool/application/product-pool.service";
import { CatalogRevisionService } from "../../src/modules/product-pool/application/catalog-revision.service";
import { OfferQuoteService } from "../../src/modules/product-pool/application/offer-quote.service";
import { HandoffService } from "../../src/modules/details/application/handoff.service";
import { retryVisualForInferredBrand } from "../../src/modules/sessions/application/visual-retry";
import { PrismaService } from "../../src/persistence/prisma/prisma.service";
import { SessionsService } from "../../src/modules/sessions/application/sessions.service";
import { TestingModule } from "@nestjs/testing";

export async function checkPublication(ctx: {
  mod: TestingModule;
  prisma: PrismaService;
  sessionsService: SessionsService;
  seedBaseSession: (id: string) => Promise<void>;
}) {
  const { mod, prisma, sessionsService, seedBaseSession } = ctx;
  const pool = mod.get(ProductPoolService),
    versions = mod.get(CatalogRevisionService);
  const quotes = mod.get(OfferQuoteService),
    h = mod.get(HandoffService);
  const ss = sessionsService as any;
  const log = (scenario: string, extra: object) =>
    console.log("AUDIT " + JSON.stringify({ scenario, ...extra }));
  const now = Date.now() - 5000;
  const common = {
    source: "sad_seller_v1",
    productPriceFen: 18400,
    shippingFen: 1000,
    stockStatus: "in_stock" as const,
    isPromo: false,
    variantMatched: true,
    conditionMatched: true,
    observedPriceAt: new Date(now),
    observedStockAt: new Date(now),
  };
  const changes: Record<string, object> = {
    price: { productPriceFen: 18500 },
    shipping: { shippingFen: null },
    fee: { mandatoryFeesFen: 50 },
    discount: { discountFen: 50 },
    stock: { stockStatus: "out_of_stock" },
    variant: { variantMatched: false },
    condition: { conditionMatched: false },
    promo: { isPromo: true },
    promoEnd: { promoEndsAt: new Date(now - 100) },
    deadline: { sellerDeadlineAt: new Date(now - 100) },
  };
  for (const [field, delta] of Object.entries(changes)) {
    for (const reverse of [false, true]) {
      const k = field + "-" + Number(reverse);
      const key = {
        productId: "Tao",
        sellerId: "local-fixture",
        skuId: k,
        currency: "CNY",
        deliveryContext: "Shanghai",
      };
      for (const [i, adjust] of (reverse
        ? [{}, delta]
        : [delta, {}]
      ).entries()) {
        await quotes.ingestObservation({
          ...key,
          ...common,
          eventId: k + "-" + i,
          collectedAt: new Date(now + 100 * i),
          ...adjust,
        });
      }
      const r = await quotes.evaluateOffer(key, {
        context: "handoff",
        nowMs: now + 500,
      });
      log("tie", {
        field,
        reverse,
        recheck: r.recheckRequired,
        eligible: r.eligibleForComparison,
        totalFen: r.deliveredTotalFen,
      });
      assert.deepEqual(
        [r.recheckRequired, r.eligibleForComparison, r.deliveredTotalFen],
        [true, false, null],
      );
    }
  }
  await seedBaseSession("s-quote");
  await seedHandoff(prisma);
  const key = {
    productId: "q-same",
    sellerId: "store-A",
    skuId: "42",
    currency: "CNY",
    deliveryContext: "Shanghai",
  };
  for (const [i, ok] of [false, true].entries())
    await quotes.ingestObservation({
      ...key,
      ...common,
      eventId: "a3-equal-time-" + i,
      variantMatched: ok,
      collectedAt: new Date(now + 100 * i),
    });
  const endpoint = process.env.A3_SELLER_QUOTE_URL!;
  delete process.env.A3_SELLER_QUOTE_URL;
  const blocked = await h.check("q-same", null);
  assert.deepEqual(
    [blocked.action, blocked.deliveredTotalFen],
    ["review", null],
  );
  process.env.A3_SELLER_QUOTE_URL = endpoint;
  const fresh = await h.check("q-same", null);
  const history = await prisma.offerObservation.count({ where: key });
  assert.deepEqual(
    [fresh.action, fresh.deliveredTotalFen, history],
    ["confirm", 19400, 3],
  );
  log("recheck", {
    unresolved: blocked.action,
    recovered: fresh.action,
    totalFen: fresh.deliveredTotalFen,
    history,
  });

  for (const explicit of [
    { brand: "HOKA" },
    { brandsInclude: ["HOKA"] },
    { brandsExclude: ["Nike"] },
    { strictBrandScope: true },
  ]) {
    assert.equal(
      retryVisualForInferredBrand(
        explicit,
        { strictBrandScope: true, brand: "HOKA" },
        0,
      ),
      false,
    );
  }
  const search = ss.searchProvider;
  const request = {
    keywords: ["鞋"],
    queryEmbedding: [0.9, 0.1, 0.1, 0.1],
    filters: { priceMax: "200" },
    limit: 10,
  };
  await versions.setRevisionForTest(1);
  await search.searchShoes(request);
  await search.searchShoes(request);
  const hits = search.getSearchCacheMetrics().cacheHits;
  assert.ok(hits > 0);
  const read = prisma.catalogState.findUnique;
  try {
    prisma.catalogState.findUnique = () => {
      throw Error("injected catalog failure");
    };
    await assert.rejects(
      search.searchShoes(request),
      /injected catalog failure/,
    );
    assert.equal(search.getSearchCacheMetrics().cacheHits, hits);
  } finally {
    prisma.catalogState.findUnique = read;
  }
  log("g1_read_failure", {
    hitsBefore: hits,
    hitsAfter: search.getSearchCacheMetrics().cacheHits,
    readRejected: true,
  });

  const emb = await prisma.productImageEmbedding.findFirstOrThrow();
  const data = { ...emb, id: "test-publication" };
  await prisma.$executeRawUnsafe(
    "CREATE TRIGGER refuse_bump BEFORE UPDATE ON CatalogState BEGIN SELECT RAISE(ABORT,'stop bump'); END",
  );
  try {
    await assert.rejects((pool as any).publishEmbedding({ data }));
  } finally {
    await prisma.$executeRawUnsafe("DROP TRIGGER refuse_bump");
  }
  assert.equal(
    await prisma.productImageEmbedding.count({ where: { id: data.id } }),
    0,
  );
  assert.equal(await versions.getRevision(), 1);
  await (pool as any).publishEmbedding({ data });
  assert.equal(await versions.getRevision(), 2);
  log("embedding", { rolledBack: true, afterRetry: 2 });

  const original = ss.writeCandidateSnapshot.bind(ss);
  await versions.setRevisionForTest(40);
  for (const mode of [
    "current_ann_then_refine",
    "light_tag_ann_fusion",
    "text",
  ]) {
    for (const twice of [false, true]) {
      await pool.updateProduct("Tao", { priceAmount: "189" });
      const assetId = "probe-" + mode + "-" + Number(twice);
      const before = await versions.getRevision();
      if (mode !== "text")
        await prisma.imageAsset.create({
          data: {
            id: assetId,
            assetGroupId: assetId,
            variantType: "demo_asset",
            bucketGroup: "demo",
            objectKey: "probe.jpg",
            uploadStatus: "registered",
          },
        });
      let attempts = 0,
        sessionId = "",
        computed: string[] = [];
      ss.writeCandidateSnapshot = async (input: any) => {
        sessionId = input.sessionId;
        attempts++;
        if (attempts === 1)
          computed = input.candidates.map((p: any) => String(p.amount));
        if (attempts === 1 || twice)
          await pool.updateProduct("Tao", {
            priceAmount: attempts === 1 ? "219" : "229",
          });
        return original(input);
      };
      const run = () =>
        mode === "text"
          ? ss.createTextSession({
              message: "帮我找200元以内的耐克运动鞋",
              categoryHint: "shoe",
              filters: { priceMax: "200" },
            })
          : ss.createSession({
              assetId,
              categoryHint: "shoe",
              entrySource: "android_app",
              filters: { priceMax: "200", searchPipelineMode: mode },
            });
      if (twice)
        await assert.rejects(
          run(),
          (e: any) =>
            e.getStatus() === 409 &&
            e.getResponse().message === "CATALOG_REVISION_CHANGED",
        );
      else await run();
      const session = await prisma.querySession.findUnique({
        where: { id: sessionId },
      });
      const active = session?.activeCandidateSnapshotId;
      const snapshots = await prisma.candidateSnapshot.findMany({
        where: { sessionId },
      });
      const prices = active
        ? (
            await prisma.candidateItem.findMany({
              where: { snapshotId: active },
            })
          ).map((x) => String(x.amount))
        : [];
      const cursors = await prisma.candidatePaginationCursor.count({
        where: { sessionId },
      });
      const after = await versions.getRevision();
      log("publication", {
        mode,
        twice,
        attempts,
        before,
        after,
        computed,
        prices,
        snapshots: snapshots.length,
        cursors,
        conflict: twice,
      });
      assert.ok(computed.includes("189") && computed.includes("179"));
      assert.equal(attempts, 2);
      assert.equal(after - before, twice ? 2 : 1);
      assert.equal(!!active, !twice);
      if (twice)
        assert.equal(session?.status, mode === "text" ? undefined : "failed");
      assert.equal(snapshots.length, twice ? 0 : 1);
      assert.equal(cursors, twice ? 0 : 1);
      assert.deepEqual(prices, twice ? [] : ["179"]);
      if (!twice)
        assert.equal(
          JSON.parse(snapshots[0].appliedFilterJson).catalogRevision,
          after,
        );
    }
  }
  ss.writeCandidateSnapshot = original;
  log("complete", { status: "pass" });
}
