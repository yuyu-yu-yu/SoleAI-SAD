import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { ConfigService } from '@nestjs/config';
import { ProductProfileResult } from '../../src/adapters/model/model-adapter.interface';
import { InMemoryCacheStore } from '../../src/cache/implementations/in-memory-cache.store';
import { SessionsService } from '../../src/modules/sessions/application/sessions.service';

export interface C2TimelineEvent {
  virtualMs: number;
  actor: 'vector' | 'recognition' | 'server' | 'client_poller' | 'user';
  event: string;
  detail?: Record<string, unknown>;
}

export interface C2ScenarioInput {
  runId: string;
  caseLabel: string;
  labelsReadyMs: number;
  vectorReadyMs: number;
  searchDurationMs: number;
  extraWaitAfterVectorMs: number;
  detailedDeadlineMs: number;
  pollIntervalMs: number;
  maxPollAttempts: number;
  waitPolicyLabel: 'custom_1s_wait' | 'config_default_30s_wait';
  edgeAction?:
    | 'none'
    | 'manual_brand_edit_before_late_label'
    | 'recrop_before_late_label'
    | 'refine_empty_result'
    | 'recognition_error';
}

export interface C2ScenarioResult {
  runId: string;
  caseLabel: string;
  waitPolicyLabel: C2ScenarioInput['waitPolicyLabel'];
  edgeAction: NonNullable<C2ScenarioInput['edgeAction']>;
  inputs: {
    labelsReadyMs: number;
    vectorReadyMs: number;
    searchDurationMs: number;
    extraWaitAfterVectorMs: number;
    detailedDeadlineMs: number;
    pollIntervalMs: number;
    maxPollAttempts: number;
    configReference: {
      initialDetailedProfileWaitMs: number;
      lightweightProfileWaitMsDefault: number;
      detailedProfileTimeoutMsDefault: number;
    };
  };
  virtualTimingMs: {
    serialFirstActionableMs: number | null;
    parallelFirstActionableMs: number;
    firstReadyPollMs: number | null;
    refinedOrAbandonMs: number;
    firstDisplayToRefinedMs: number | null;
    browsingGainOverSerialMs: number | null;
  };
  wallClockMs: number;
  deviceEndToEndP95Ms: null;
  finalTagStatus: 'ready' | 'failed' | 'pending_timeout';
  pollAttempts: number;
  screenOutcome: string;
  screenHistory: Array<{
    virtualMs: number;
    screen: string;
    snapshotId: string;
    revision: number;
    cropId: string;
    brandVisible: string | null;
  }>;
  storedProfileAfterLateLabel?: {
    brand: string | null;
    userEdited: boolean;
    recognizedOriginalBrand: string | null;
  };
  events: C2TimelineEvent[];
}

interface ScheduledTimer {
  id: number;
  runAt: number;
  fn: () => void;
  cleared: boolean;
}

/**
 * Deterministic virtual-clock controller that hooks global setTimeout/clearTimeout
 * strictly for the duration of a single scenario so real SessionsService.withTimeout
 * and polling delays execute deterministically in virtual milliseconds.
 */
class VirtualClockController {
  private now = 0;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];
  private origSetTimeout = globalThis.setTimeout;
  private origClearTimeout = globalThis.clearTimeout;
  private origDateNow = Date.now;
  private installed = false;

  get currentMs(): number {
    return this.now;
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    const self = this;
    (globalThis as unknown as { setTimeout: unknown }).setTimeout = (
      fn: (...args: unknown[]) => void,
      delay = 0,
      ...args: unknown[]
    ) => {
      const id = self.nextId++;
      const ms = Math.max(0, Number(delay) || 0);
      self.timers.push({
        id,
        runAt: self.now + ms,
        fn: () => fn(...args),
        cleared: false,
      });
      return id as unknown as NodeJS.Timeout;
    };
    (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = (
      handle: unknown,
    ) => {
      const id = Number(handle);
      const found = self.timers.find((t) => t.id === id);
      if (found) found.cleared = true;
    };
    Date.now = () => 1798500000000 + self.now;
  }

  uninstall(): void {
    if (!this.installed) return;
    globalThis.setTimeout = this.origSetTimeout;
    globalThis.clearTimeout = this.origClearTimeout;
    Date.now = this.origDateNow;
    this.installed = false;
  }

  async flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
  }

  async advanceTo(targetMs: number): Promise<void> {
    await this.flushMicrotasks();
    while (true) {
      const active = this.timers
        .filter((t) => !t.cleared && t.runAt <= targetMs)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
      if (active.length === 0) break;
      const next = active[0];
      next.cleared = true;
      this.now = next.runAt;
      next.fn();
      await this.flushMicrotasks();
    }
    this.now = Math.max(this.now, targetMs);
    await this.flushMicrotasks();
  }

  async stepUntilSettled<T>(promise: Promise<T>, maxVirtualMs = 200000): Promise<T> {
    let settled = false;
    let value!: T;
    let err: unknown;
    let rejected = false;
    promise.then(
      (v) => {
        settled = true;
        value = v;
      },
      (e) => {
        settled = true;
        rejected = true;
        err = e;
      },
    );

    await this.flushMicrotasks();
    while (!settled) {
      const active = this.timers
        .filter((t) => !t.cleared)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
      if (active.length === 0) {
        throw new Error(`VirtualClock deadlock at t=${this.now}ms with no pending timers.`);
      }
      const next = active[0];
      if (next.runAt > maxVirtualMs) {
        throw new Error(`VirtualClock exceeded safety bound ${maxVirtualMs}ms.`);
      }
      next.cleared = true;
      this.now = next.runAt;
      next.fn();
      await this.flushMicrotasks();
    }
    if (rejected) throw err;
    return value;
  }
}

function makeAdidasProfile(): ProductProfileResult {
  return {
    category: 'shoe',
    brand: 'Adidas',
    modelLine: 'Ultraboost',
    colorFamily: 'white',
    colorway: 'white',
    shoeType: 'running',
    size: null,
    color: 'white',
    styleTags: [],
    sceneTags: [],
    keywords: ['Adidas', 'Ultraboost', '白色', '跑鞋'],
    confidence: 0.93,
    raw: { source: 'c2_controlled_vision_adapter' },
  };
}

export async function runC2Scenario(
  input: C2ScenarioInput,
): Promise<C2ScenarioResult> {
  const wallStart = performance.now();
  const clock = new VirtualClockController();
  const events: C2TimelineEvent[] = [];
  const screenHistory: C2ScenarioResult['screenHistory'] = [];
  const edgeAction = input.edgeAction ?? 'none';

  clock.install();
  try {
    const sessionId = `sess_${input.runId.toLowerCase()}`;
    let storedProfile: {
      id: string;
      sessionId: string;
      category: string;
      brand: string | null;
      size: string | null;
      color: string | null;
      keywordsJson: string;
      styleTagsJson: string;
      sceneTagsJson: string;
      confidence: number;
      rawJson: string;
    } = {
      id: 'profile_1',
      sessionId,
      category: 'shoe',
      brand: null,
      size: null,
      color: null,
      keywordsJson: '["鞋"]',
      styleTagsJson: '[]',
      sceneTagsJson: '[]',
      confidence: 0,
      rawJson: JSON.stringify({
        source: 'fast_image_session_placeholder',
        detailedProfileStatus: 'pending',
      }),
    };

    // Mutable session view tracked by client guard (mirrors Flutter ClientRequestGuard)
    let clientGeneration = 1;
    let serverRevision = 0;
    let activeCropId = 'crop-a';
    let currentSnapshotId = 'snap-init';
    let visibleBrand: string | null = null;
    let snapshotCounter = 0;

    const prismaMock = {
      productProfileSnapshot: {
        findUnique: async () => storedProfile,
        updateMany: async ({ where, data }: {
          where: { sessionId: string; rawJson: string; session: { is: { OR: [{ activeCropId: string }, unknown] } } };
          data: Partial<typeof storedProfile>;
        }) => {
          if (where.sessionId !== sessionId || where.rawJson !== storedProfile.rawJson ||
              where.session.is.OR[0].activeCropId !== activeCropId) return { count: 0 };
          storedProfile = { ...storedProfile, ...data };
          return { count: 1 };
        },
        upsert: async (args: { create: typeof storedProfile; update: Partial<typeof storedProfile> }) => {
          storedProfile = { ...storedProfile, ...args.update };
          return storedProfile;
        },
        update: async (args: { data: Partial<typeof storedProfile> }) => {
          storedProfile = { ...storedProfile, ...args.data };
          return storedProfile;
        },
      },
      queryImagePreprocessSnapshot: {
        findFirst: async ({ where }: { where: { id: string; sessionId: string } }) =>
          where.id === activeCropId && where.sessionId === sessionId
            ? { id: activeCropId, status: 'ready', embeddingVectorJson: '[0.9,0.2,0.1]' }
            : null,
      },
      querySession: {
        findUnique: async () => ({
          id: sessionId,
          assetId: 'asset_1',
          currentTurnIndex: 0,
          revision: serverRevision,
          activeCropId,
          activeCandidateSnapshotId: currentSnapshotId,
          status: 'ready',
          stage: 'candidate_ready',
          degraded: false,
          profileSnapshot: storedProfile,
          filterSnapshots: [{ rawJson: JSON.stringify({ searchPipelineMode: 'light_tag_ann_fusion' }) }],
          queryImagePreprocessSnapshots: [
            {
              id: activeCropId,
              status: 'ready',
              embeddingVectorJson: JSON.stringify([0.9, 0.2, 0.1]),
            },
          ],
          candidateSnapshots: [{ id: currentSnapshotId }],
        }),
        update: async () => ({}),
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fn({
          querySession: {
            updateMany: async ({ where, data }: {
              where: { id: string; revision: number; activeCropId: string | null; activeCandidateSnapshotId: string | null };
              data: { activeCandidateSnapshotId: string };
            }) => {
              if (where.id !== sessionId || where.revision !== serverRevision ||
                  where.activeCropId !== activeCropId ||
                  where.activeCandidateSnapshotId !== currentSnapshotId) return { count: 0 };
              currentSnapshotId = data.activeCandidateSnapshotId;
              return { count: 1 };
            },
          },
          candidateSnapshot: { create: async () => ({}) },
          candidateItem: { createMany: async () => ({}) },
          fallbackSnapshot: { create: async () => ({}) },
        }),
    };

    const config = new ConfigService({
      search: {
        initialDetailedProfileWaitMs: 1500,
        lightweightProfileWaitMs: input.extraWaitAfterVectorMs,
        detailedProfileTimeoutMs: input.detailedDeadlineMs,
        initialReturnLimit: 30,
        prefetchLimit: 30,
      },
    });

    const service = Object.create(SessionsService.prototype) as Record<string, any>;
    service.prisma = prismaMock;
    service.config = config;
    service.cache = new InMemoryCacheStore();
    service.fallbackService = {
      buildFallbackReason: (reason: string) => ({ reason }),
    };
    service.candidatesService = {
      createPaginationCursorForSnapshot: async () => ({}),
    };
    service.candidateItemAdapter = {
      toCandidateItemCreateManyData: () => ({}),
    };
    service.sessionViewAdapter = {
      toSessionDetail: () => ({
        session: { sessionId },
        productProfile: {
          category: storedProfile.category,
          brand: storedProfile.brand,
          raw: JSON.parse(storedProfile.rawJson),
        },
      }),
    };
    service.candidateSearchContextAdapter = {
      toProfile: (snap: typeof storedProfile) => {
        const raw = JSON.parse(snap.rawJson);
        return {
          category: snap.category,
          brand: snap.brand,
          modelLine: raw.modelLine ?? null,
          colorFamily: raw.colorFamily ?? null,
          colorway: raw.colorway ?? null,
          shoeType: raw.shoeType ?? null,
          size: snap.size,
          color: snap.color,
          styleTags: JSON.parse(snap.styleTagsJson),
          sceneTags: JSON.parse(snap.sceneTagsJson),
          keywords: JSON.parse(snap.keywordsJson),
          confidence: snap.confidence,
          raw,
        };
      },
      toFilterRaw: () => ({ searchPipelineMode: 'light_tag_ann_fusion' }),
      toQueryEmbedding: () => [0.9, 0.2, 0.1],
      toKeywords: () => ['鞋'],
    };
    service.queryImagePreprocess = {
      getCropImageUrl: async () => 'https://example.invalid/crop.jpg',
    };

    // Delayed vision recognition adapter controlled by virtual clock
    service.productProfileAdapter = {
      identifyProductProfile: async () => {
        events.push({
          virtualMs: clock.currentMs,
          actor: 'recognition',
          event: 'recognition_started',
          detail: {
            labelsReadyMs: input.labelsReadyMs,
            deadlineMs: input.detailedDeadlineMs,
            willError: edgeAction === 'recognition_error',
          },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, input.labelsReadyMs));
        if (edgeAction === 'recognition_error') {
          events.push({
            virtualMs: clock.currentMs,
            actor: 'recognition',
            event: 'recognition_failed_error',
          });
          throw new Error('VISION_MODEL_UNAVAILABLE');
        }
        events.push({
          virtualMs: clock.currentMs,
          actor: 'recognition',
          event: 'recognition_adapter_resolved',
          detail: { predictedBrand: 'Adidas' },
        });
        return makeAdidasProfile();
      },
    };

    // Delayed search provider (each search takes input.searchDurationMs in virtual time)
    const makeFakeCandidates = (tag: string, empty = false) =>
      empty
        ? []
        : [
            {
              title: `${tag} Shoe 1`,
              platformName: 'tmall',
              amount: '399.00',
              currency: 'CNY',
              shopName: 'Store',
              shopType: 'flagship',
              stockStatus: 'in_stock' as const,
              coverImageUrl: 'https://example.invalid/1.jpg',
              productUrl: 'https://example.invalid/1',
              matchSummary: { displayScore: 0.9 },
              normalizedAttributes: { productId: `${tag}_p1` },
              rawPayload: {},
              recommendationReason: [tag],
            },
          ];

    service.searchProvider = {
      searchFastAnnShoes: async () => {
        events.push({
          virtualMs: clock.currentMs,
          actor: 'server',
          event: 'fast_ann_search_started',
        });
        await new Promise<void>((resolve) => setTimeout(resolve, input.searchDurationMs));
        events.push({
          virtualMs: clock.currentMs,
          actor: 'server',
          event: 'fast_ann_search_completed',
        });
        return makeFakeCandidates('fast_ann');
      },
      searchShoes: async () => {
        const isEmptyRefine = edgeAction === 'refine_empty_result';
        events.push({
          virtualMs: clock.currentMs,
          actor: 'server',
          event: 'fusion_search_started',
          detail: { emptyResult: isEmptyRefine },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, input.searchDurationMs));
        events.push({
          virtualMs: clock.currentMs,
          actor: 'server',
          event: 'fusion_search_completed',
          detail: { count: isEmptyRefine ? 0 : 1 },
        });
        return makeFakeCandidates('fusion', isEmptyRefine);
      },
    };

    service.writeCandidateSnapshot = async () => {
      snapshotCounter += 1;
      return `snap-${snapshotCounter}`;
    };

    const runWorkflow = async () => {
      // t = 0: start vector extraction AND detailed profile recognition in parallel
      const asset = { id: 'asset_1', bucketGroup: 'test', objectKey: 'shoe.jpg' };
      const detailedProfilePromise: Promise<ProductProfileResult | null> =
        service.runDetailedProfileJob({
          sessionId,
          expectedCropId: activeCropId,
          asset,
          categoryHint: 'shoe',
          queryImageUrl: 'https://example.invalid/crop.jpg',
          box: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
        });
      void detailedProfilePromise;

      events.push({
        virtualMs: clock.currentMs,
        actor: 'vector',
        event: 'vector_extraction_started',
      });
      await new Promise<void>((resolve) => setTimeout(resolve, input.vectorReadyMs));
      events.push({
        virtualMs: clock.currentMs,
        actor: 'vector',
        event: 'vector_ready',
      });

      // Call REAL SessionsService.searchLightTagAnnFusionWithFallback!
      const filters: Record<string, unknown> = {
        searchPipelineMode: 'light_tag_ann_fusion',
      };
      const initialSearch = await service.searchLightTagAnnFusionWithFallback({
        sessionId,
        expectedCropId: activeCropId,
        asset,
        categoryHint: 'shoe',
        box: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
        profilePromise: detailedProfilePromise,
        queryEmbedding: [0.9, 0.2, 0.1],
        queryImageUrl: 'https://example.invalid/crop.jpg',
        filters,
      });

      const firstActionableMs = clock.currentMs;
      const initialUsedFusion = Boolean(filters.profileSearchConstraints);
      currentSnapshotId = initialUsedFusion ? 'snap-initial-fusion' : 'snap-initial-fast';
      visibleBrand = initialUsedFusion ? storedProfile.brand : null;
      events.push({
        virtualMs: firstActionableMs,
        actor: 'server',
        event: 'first_actionable_screen_ready',
        detail: {
          modeUsed: initialUsedFusion ? 'initial_fusion' : 'fast_ann_fallback',
          candidateCount: initialSearch.candidates.length,
        },
      });
      screenHistory.push({
        virtualMs: firstActionableMs,
        screen: initialUsedFusion ? 'initial_fusion_list' : 'first_usable_visual_list',
        snapshotId: currentSnapshotId,
        revision: serverRevision,
        cropId: activeCropId,
        brandVisible: visibleBrand,
      });

      // If initial screen ALREADY used fused labels (e.g. labelsReady=500ms < vectorReady=2000ms), no polling needed!
      if (initialUsedFusion) {
        return {
          firstActionableMs,
          firstReadyPollMs: null as number | null,
          refinedOrAbandonMs: firstActionableMs,
          pollAttempts: 0,
          finalTagStatus: 'ready' as const,
          screenOutcome: 'immediate_fusion_no_polling_needed',
        };
      }

      // Schedule optional mid-flight user intervention (manual brand edit or re-crop)
      if (edgeAction === 'manual_brand_edit_before_late_label') {
        setTimeout(() => {
          serverRevision += 1;
          clientGeneration += 1;
          visibleBrand = 'Nike';
          const prevRaw = JSON.parse(storedProfile.rawJson);
          storedProfile = {
            ...storedProfile,
            brand: 'Nike',
            rawJson: JSON.stringify({
              ...prevRaw,
              userEdited: true,
              userProfilePatch: { brand: 'Nike' },
            }),
          };
          currentSnapshotId = 'snap-manual-nike';
          events.push({
            virtualMs: clock.currentMs,
            actor: 'user',
            event: 'manual_brand_edit_confirmed',
            detail: { brand: 'Nike', revision: serverRevision, generation: clientGeneration },
          });
          screenHistory.push({
            virtualMs: clock.currentMs,
            screen: 'manual_brand_nike_list',
            snapshotId: currentSnapshotId,
            revision: serverRevision,
            cropId: activeCropId,
            brandVisible: 'Nike',
          });
        }, 7000); // fires at firstActionable(5000) + 7000 = 12000ms
      } else if (edgeAction === 'recrop_before_late_label') {
        setTimeout(() => {
          serverRevision += 1;
          clientGeneration += 1;
          activeCropId = 'crop-b';
          currentSnapshotId = 'snap-crop-b';
          events.push({
            virtualMs: clock.currentMs,
            actor: 'user',
            event: 'subject_recrop_confirmed',
            detail: { cropId: 'crop-b', revision: serverRevision, generation: clientGeneration },
          });
          screenHistory.push({
            virtualMs: clock.currentMs,
            screen: 'recrop_b_list',
            snapshotId: currentSnapshotId,
            revision: serverRevision,
            cropId: activeCropId,
            brandVisible: null,
          });
        }, 5000); // fires at 10000ms
      }

      // Client polling loop bound to origin snapshot S (mirrors FigmaResultsPage._pollForDetailedProfileAndRefresh)
      const originGeneration = clientGeneration;
      const originRevision = serverRevision;
      const originCropId = activeCropId;
      let pollAttempts = 0;
      let firstReadyPollMs: number | null = null;

      for (let attempt = 0; attempt < input.maxPollAttempts; attempt += 1) {
        if (
          clientGeneration !== originGeneration ||
          serverRevision !== originRevision ||
          activeCropId !== originCropId
        ) {
          const abandonedAtMs = clock.currentMs;
          events.push({
            virtualMs: abandonedAtMs,
            actor: 'client_poller',
            event: 'poll_abandoned_stale_origin',
            detail: {
              originGeneration,
              currentGeneration: clientGeneration,
              originRevision,
              currentRevision: serverRevision,
              originCropId,
              currentCropId: activeCropId,
            },
          });
          // Let background recognition still finish if before deadline to prove writeDetailedProfileSnapshot protection!
          await detailedProfilePromise;
          const rawAfter = JSON.parse(storedProfile.rawJson);
          return {
            firstActionableMs,
            firstReadyPollMs: null,
            refinedOrAbandonMs: abandonedAtMs,
            pollAttempts,
            finalTagStatus: (rawAfter.detailedProfileStatus === 'failed' ? 'failed' : 'ready') as
              | 'ready'
              | 'failed',
            screenOutcome:
              edgeAction === 'manual_brand_edit_before_late_label'
                ? 'abandoned_stale_poll_kept_manual_nike'
                : 'abandoned_stale_poll_kept_new_crop',
          };
        }

        pollAttempts += 1;
        const pollStartedAt = clock.currentMs;
        const statusNow = service.detailedProfileStatus(storedProfile);
        events.push({
          virtualMs: pollStartedAt,
          actor: 'client_poller',
          event: 'poll_attempt',
          detail: { attempt: pollAttempts, detailedProfileStatus: statusNow },
        });

        const refineResp = await service.refineCandidates(sessionId);
        const refineStatus: string = refineResp.refine.status;

        if (refineStatus === 'ready' || refineStatus === 'degraded_ready') {
          firstReadyPollMs = pollStartedAt;
          const refinedFinishedAt = clock.currentMs;
          // Re-check origin view after refine search completes!
          if (
            clientGeneration !== originGeneration ||
            serverRevision !== originRevision ||
            activeCropId !== originCropId
          ) {
            events.push({
              virtualMs: refinedFinishedAt,
              actor: 'client_poller',
              event: 'refine_result_discarded_origin_changed',
            });
            return {
              firstActionableMs,
              firstReadyPollMs,
              refinedOrAbandonMs: refinedFinishedAt,
              pollAttempts,
              finalTagStatus: 'ready' as const,
              screenOutcome: 'discarded_post_refine_origin_changed',
            };
          }

          currentSnapshotId = refineResp.refine.candidateSnapshotId ?? 'snap-refined';
          visibleBrand = storedProfile.brand;
          const isEmpty = edgeAction === 'refine_empty_result';
          events.push({
            virtualMs: refinedFinishedAt,
            actor: 'client_poller',
            event: isEmpty ? 'refined_empty_list_accepted' : 'refined_list_accepted',
            detail: { snapshotId: currentSnapshotId, brandVisible: visibleBrand },
          });
          screenHistory.push({
            virtualMs: refinedFinishedAt,
            screen: isEmpty ? 'refined_confirmed_empty_list' : 'refined_fusion_list',
            snapshotId: currentSnapshotId,
            revision: serverRevision,
            cropId: activeCropId,
            brandVisible: visibleBrand,
          });
          return {
            firstActionableMs,
            firstReadyPollMs,
            refinedOrAbandonMs: refinedFinishedAt,
            pollAttempts,
            finalTagStatus: 'ready' as const,
            screenOutcome: isEmpty
              ? 'accepted_confirmed_empty_refined_list'
              : 'accepted_refined_fusion_list',
          };
        }

        if (refineStatus === 'tag_failed') {
          events.push({
            virtualMs: clock.currentMs,
            actor: 'client_poller',
            event: 'poll_stopped_tag_failed_kept_first_screen',
            detail: { pollAttempts },
          });
          return {
            firstActionableMs,
            firstReadyPollMs: null,
            refinedOrAbandonMs: clock.currentMs,
            pollAttempts,
            finalTagStatus: 'failed' as const,
            screenOutcome: 'kept_first_usable_screen_after_tag_failed',
          };
        }

        if (attempt + 1 < input.maxPollAttempts) {
          await new Promise<void>((resolve) => setTimeout(resolve, input.pollIntervalMs));
        }
      }

      events.push({
        virtualMs: clock.currentMs,
        actor: 'client_poller',
        event: 'poll_stopped_max_attempts_kept_first_screen',
        detail: { maxPollAttempts: input.maxPollAttempts },
      });
      return {
        firstActionableMs,
        firstReadyPollMs: null,
        refinedOrAbandonMs: clock.currentMs,
        pollAttempts,
        finalTagStatus: 'pending_timeout' as const,
        screenOutcome: 'kept_first_usable_screen_after_poll_cap',
      };
    };

    const outcome = await clock.stepUntilSettled(runWorkflow());
    const wallClockMs = Number((performance.now() - wallStart).toFixed(3));
    const serialFirstMs =
      edgeAction === 'recognition_error' || input.labelsReadyMs > input.detailedDeadlineMs
        ? null
        : input.labelsReadyMs + input.vectorReadyMs + input.searchDurationMs;
    const rawFinal = JSON.parse(storedProfile.rawJson);

    return {
      runId: input.runId,
      caseLabel: input.caseLabel,
      waitPolicyLabel: input.waitPolicyLabel,
      edgeAction,
      inputs: {
        labelsReadyMs: input.labelsReadyMs,
        vectorReadyMs: input.vectorReadyMs,
        searchDurationMs: input.searchDurationMs,
        extraWaitAfterVectorMs: input.extraWaitAfterVectorMs,
        detailedDeadlineMs: input.detailedDeadlineMs,
        pollIntervalMs: input.pollIntervalMs,
        maxPollAttempts: input.maxPollAttempts,
        configReference: {
          initialDetailedProfileWaitMs: 1500,
          lightweightProfileWaitMsDefault: 30000,
          detailedProfileTimeoutMsDefault: 30000,
        },
      },
      virtualTimingMs: {
        serialFirstActionableMs: serialFirstMs,
        parallelFirstActionableMs: outcome.firstActionableMs,
        firstReadyPollMs: outcome.firstReadyPollMs,
        refinedOrAbandonMs: outcome.refinedOrAbandonMs,
        firstDisplayToRefinedMs:
          outcome.firstReadyPollMs !== null
            ? outcome.refinedOrAbandonMs - outcome.firstActionableMs
            : null,
        browsingGainOverSerialMs:
          serialFirstMs !== null
            ? serialFirstMs - outcome.firstActionableMs
            : null,
      },
      wallClockMs,
      deviceEndToEndP95Ms: null,
      finalTagStatus: outcome.finalTagStatus,
      pollAttempts: outcome.pollAttempts,
      screenOutcome: outcome.screenOutcome,
      screenHistory,
      storedProfileAfterLateLabel: {
        brand: storedProfile.brand,
        userEdited: rawFinal.userEdited === true,
        recognizedOriginalBrand: rawFinal.recognizedProfileOriginal?.brand ?? null,
      },
      events,
    };
  } finally {
    clock.uninstall();
  }
}

export async function runC2Suite(): Promise<{
  scenarios: C2ScenarioResult[];
  deviceBenchmarkStatus: {
    status: 'not_run';
    reason: string;
    targetPhotoFirstScreenP95Ms: number;
    targetFollowUpP95Ms: number;
  };
}> {
  const base = {
    vectorReadyMs: 2000,
    searchDurationMs: 2000,
    pollIntervalMs: 2000,
    maxPollAttempts: 20,
  };

  const specs: C2ScenarioInput[] = [
    // Reference 40s scenario with extended deadline (60s): verifies 44s serial / 5s first / 41s ready poll / 43s refined
    {
      runId: 'C2-001',
      caseLabel: 'reference_40s_deadline_60s_wait_1s',
      labelsReadyMs: 40000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 60000,
      waitPolicyLabel: 'custom_1s_wait',
      ...base,
    },
    // Deadline control: 40s labels with prototype default 30s deadline -> MUST fail at 30s, NEVER refine at 43s
    {
      runId: 'C2-002',
      caseLabel: 'deadline_control_40s_deadline_30s_wait_1s',
      labelsReadyMs: 40000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'custom_1s_wait',
      ...base,
    },
    // Matrix: 0.5s labels with 1s wait vs 30s default wait
    {
      runId: 'C2-003',
      caseLabel: 'matrix_0_5s_deadline_30s_wait_1s',
      labelsReadyMs: 500,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'custom_1s_wait',
      ...base,
    },
    {
      runId: 'C2-004',
      caseLabel: 'matrix_0_5s_deadline_30s_default_30s_wait',
      labelsReadyMs: 500,
      extraWaitAfterVectorMs: 30000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'config_default_30s_wait',
      ...base,
    },
    // Matrix: 8s labels with 1s wait vs 30s default wait
    {
      runId: 'C2-005',
      caseLabel: 'matrix_8s_deadline_30s_wait_1s',
      labelsReadyMs: 8000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'custom_1s_wait',
      ...base,
    },
    {
      runId: 'C2-006',
      caseLabel: 'matrix_8s_deadline_30s_default_30s_wait',
      labelsReadyMs: 8000,
      extraWaitAfterVectorMs: 30000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'config_default_30s_wait',
      ...base,
    },
    // Matrix: 40s labels with default 30s wait under 30s deadline and 60s deadline
    {
      runId: 'C2-007',
      caseLabel: 'matrix_40s_deadline_30s_default_30s_wait',
      labelsReadyMs: 40000,
      extraWaitAfterVectorMs: 30000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'config_default_30s_wait',
      ...base,
    },
    {
      runId: 'C2-008',
      caseLabel: 'matrix_40s_deadline_60s_default_30s_wait',
      labelsReadyMs: 40000,
      extraWaitAfterVectorMs: 30000,
      detailedDeadlineMs: 60000,
      waitPolicyLabel: 'config_default_30s_wait',
      ...base,
    },
    // Edge scenarios: manual edit, re-crop, confirmed empty refine, recognition failure
    {
      runId: 'C2-009',
      caseLabel: 'edge_manual_brand_edit_before_40s_late_label',
      labelsReadyMs: 40000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 60000,
      waitPolicyLabel: 'custom_1s_wait',
      edgeAction: 'manual_brand_edit_before_late_label',
      ...base,
    },
    {
      runId: 'C2-010',
      caseLabel: 'edge_recrop_before_40s_late_label',
      labelsReadyMs: 40000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 60000,
      waitPolicyLabel: 'custom_1s_wait',
      edgeAction: 'recrop_before_late_label',
      ...base,
    },
    {
      runId: 'C2-011',
      caseLabel: 'edge_refine_returns_confirmed_empty',
      labelsReadyMs: 8000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'custom_1s_wait',
      edgeAction: 'refine_empty_result',
      ...base,
    },
    {
      runId: 'C2-012',
      caseLabel: 'edge_recognition_provider_failure',
      labelsReadyMs: 6000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 30000,
      waitPolicyLabel: 'custom_1s_wait',
      edgeAction: 'recognition_error',
      ...base,
    },
  ];

  const scenarios: C2ScenarioResult[] = [];
  for (const spec of specs) {
    scenarios.push(await runC2Scenario(spec));
  }

  return {
    scenarios,
    deviceBenchmarkStatus: {
      status: 'not_run',
      reason:
        'No physical-device series in this controlled clock experiment; virtual-clock and harness wall-clock timings are reported separately and never used as real-device P95.',
      targetPhotoFirstScreenP95Ms: 4500,
      targetFollowUpP95Ms: 1800,
    },
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

  runC2Suite()
    .then((output) => {
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), JSON.stringify(output, null, 2) + '\n', 'utf8');
      }
      console.log(
        JSON.stringify(
          output.scenarios.map((s) => ({
            runId: s.runId,
            caseLabel: s.caseLabel,
            virtualTimingMs: s.virtualTimingMs,
            wallClockMs: s.wallClockMs,
            finalTagStatus: s.finalTagStatus,
            pollAttempts: s.pollAttempts,
            screenOutcome: s.screenOutcome,
            storedProfileAfterLateLabel: s.storedProfileAfterLateLabel,
          })),
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
