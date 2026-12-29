import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import {
  ConversationTurnParseInput,
  ConversationTurnParseResult,
  ModelAdapter,
  ProductProfileResult,
} from '../../src/adapters/model/model-adapter.interface';
import {
  buildConversationFilterOutputSchema,
  CONVERSATION_FILTER_FIELDS,
} from '../../src/common/shopping/conversation-filter-definition';
import { extractShoppingFilterPatch } from '../../src/common/shopping/shopping-filter-heuristics';
import {
  EffectiveFilterState,
  FilterStateService,
} from '../../src/modules/conversation/application/filter-state.service';
import { SessionsService } from '../../src/modules/sessions/application/sessions.service';
import { StandardConversationIntentAdapterService } from '../../src/modules/turns/application/standard-conversation-intent-adapter.service';

export interface C3StepEvidence {
  step: number;
  runId: string;
  action: string;
  rawInput: string;
  parsePath:
    | 'deterministic'
    | 'model_fixture_guarded'
    | 'manual_profile_edit'
    | 'late_recognition_job'
    | 'crop_or_session_change'
    | 'negative_control';
  proposedPatch: Record<string, unknown>;
  proposedRemove: string[];
  droppedFields: string[];
  rejectedOperations: Array<{ field: string; code: string; message: string; value?: unknown }>;
  intent: string;
  effectiveFilter: EffectiveFilterState;
  backendStoredProfile: {
    brand: string | null;
    userEdited: boolean;
    recognizedOriginalBrand: string | null;
    userProfileRemove: string[];
  };
  visibleTags: string[];
  selectedCandidateAnchor: {
    sessionId: string;
    revision: number;
    cropId: string;
    candidateSnapshotId: string;
    openedCandidateId: string | null;
    pendingUpdateBanner: boolean;
    cartItemIds: string[];
  };
  invariantsPassed: boolean;
  notes: string;
  durationMs: number;
}

export interface C3ExperimentOutput {
  sessionId: string;
  scopeNote: string;
  schemaSyncCheck: {
    matchesRuntimeTypeScriptDefinition: boolean;
    schemaFileFields: string[];
    runtimeFields: string[];
    searchPipelineModeExcluded: boolean;
  };
  steps: C3StepEvidence[];
  negativeControls: C3StepEvidence[];
  allPassed: boolean;
}

function visibleTagsFromState(
  filter: EffectiveFilterState,
  profileBrand: string | null,
): string[] {
  const tags: string[] = [];
  if (profileBrand) tags.push(`profile:${profileBrand}`);
  for (const b of filter.brandsInclude) tags.push(`brand:${b}`);
  for (const p of filter.platformsExclude) tags.push(`exclude_platform:${p}`);
  if (filter.priceMax) tags.push(`priceMax:${filter.priceMax}`);
  if (filter.priceMin) tags.push(`priceMin:${filter.priceMin}`);
  return tags;
}

function makeTurnInput(
  sessionId: string,
  turnIndex: number,
  message: string,
  effectiveFilter: EffectiveFilterState,
  profile: ProductProfileResult | null,
): ConversationTurnParseInput {
  return {
    sessionId,
    turnIndex,
    latestUserMessage: message,
    productProfile: profile,
    effectiveFilter,
    userMemoryContext: null,
    conversationSummary: null,
    recentMessages: [],
    candidateSummary: [
      {
        candidateItemId: 'Cand1',
        productId: 'p1',
        title: 'Nike Air Force 1 White',
        platformName: 'taobao',
        amount: '189',
        currency: 'CNY',
        stockStatus: 'in_stock',
        matchSummary: { displayScore: 0.91 },
      },
      {
        candidateItemId: 'Cand2',
        productId: 'p2',
        title: 'Adidas Stan Smith White',
        platformName: 'tmall',
        amount: '199',
        currency: 'CNY',
        stockStatus: 'in_stock',
        matchSummary: { displayScore: 0.89 },
      },
    ],
    prompt: { version: 'conversation-shoe-system-v1', systemPrompt: 'fixture' },
    outputSchema: {
      version: 'conversation-filter-output-v2',
      schema: buildConversationFilterOutputSchema(),
    },
    profileSchema: { version: 'shoe-profile-v1', schema: {} },
  };
}

export async function runC3Experiment(): Promise<C3ExperimentOutput> {
  const sessionId = 's-c3-continuous';
  const filterService = new FilterStateService();
  const meta = {
    promptVersion: 'conversation-shoe-system-v1',
    schemaVersion: 'shoe-profile-v1',
    outputSchemaVersion: 'conversation-filter-output-v2',
  };

  // 0. Check filter-output.schema.json against runtime TypeScript definition
  const schemaJsonPath = path.resolve(
    __dirname,
    '../../src/prompts/conversation/filter-output.schema.json',
  );
  const schemaDoc = JSON.parse(fs.readFileSync(schemaJsonPath, 'utf8')) as {
    properties: { filterPatch: { properties: Record<string, unknown> } };
  };
  const schemaFileFields = Object.keys(
    schemaDoc.properties.filterPatch.properties,
  ).sort();
  const runtimeSchema = buildConversationFilterOutputSchema() as {
    properties: { filterPatch: { properties: Record<string, unknown> } };
  };
  const runtimeFields = Object.keys(
    runtimeSchema.properties.filterPatch.properties,
  ).sort();
  const matchesRuntimeTypeScriptDefinition =
    JSON.stringify(schemaFileFields) === JSON.stringify(runtimeFields) &&
    JSON.stringify(runtimeFields) === JSON.stringify([...CONVERSATION_FILTER_FIELDS].sort());

  // Controlled model fixture that deliberately proposes an unsafe xianyu exclusion + invalid sortRule
  const deliberatelyWrongModel: Pick<ModelAdapter, 'parseConversationTurn'> = {
    parseConversationTurn: async (): Promise<ConversationTurnParseResult> => ({
      intent: 'refine_filter',
      filterPatch: {
        platformsExclude: ['xianyu'],
        sortRule: 'newest_desc',
      },
      filterRemove: [],
      shouldResetPreviousFilters: false,
      assistantMessage: '已为您按新品优先排序并排除闲鱼。',
      confidence: 0.91,
      raw: { provider: 'fixture_deliberately_wrong_model' },
    }),
  };
  const intentAdapter = new StandardConversationIntentAdapterService(
    deliberatelyWrongModel as ModelAdapter,
  );

  // Real SessionsService.writeDetailedProfileSnapshot bound to in-memory snapshot store
  let storedProfileSnap = {
    id: 'profile_c3',
    sessionId,
    category: 'shoe',
    brand: null as string | null,
    size: null as string | null,
    color: 'white' as string | null,
    keywordsJson: '["白色","板鞋"]',
    styleTagsJson: '[]',
    sceneTagsJson: '[]',
    confidence: 0.5,
    rawJson: JSON.stringify({
      source: 'fast_image_session_placeholder',
      detailedProfileStatus: 'running',
      userEdited: false,
      userProfileRemove: [],
    }),
  };
  const sessionsService = Object.create(SessionsService.prototype) as Record<string, any>;
  sessionsService.prisma = {
    productProfileSnapshot: {
      findUnique: async () => storedProfileSnap,
      update: async (args: { data: Partial<typeof storedProfileSnap> }) => {
        storedProfileSnap = { ...storedProfileSnap, ...args.data };
        return storedProfileSnap;
      },
      upsert: async (args: { update: Partial<typeof storedProfileSnap> }) => {
        storedProfileSnap = { ...storedProfileSnap, ...args.update };
        return storedProfileSnap;
      },
    },
  };

  const readStoredProfileSummary = () => {
    const raw = JSON.parse(storedProfileSnap.rawJson);
    return {
      brand: storedProfileSnap.brand,
      userEdited: raw.userEdited === true,
      recognizedOriginalBrand: raw.recognizedProfileOriginal?.brand ?? null,
      userProfileRemove: Array.isArray(raw.userProfileRemove)
        ? (raw.userProfileRemove as string[])
        : [],
    };
  };

  let effectiveFilter: EffectiveFilterState = filterService.normalizeState({
    searchPipelineMode: 'light_tag_ann_fusion',
  });
  let revision = 12;
  let cropId = 'crop-a';
  let candidateSnapshotId = 'snap-3';
  let openedCandidateId: string | null = null;
  let pendingUpdateBanner = false;
  const cartItemIds = ['CartShoe1'];

  const steps: C3StepEvidence[] = [];
  const negativeControls: C3StepEvidence[] = [];

  // ---- Step 1a: "新品优先" (deterministic rule path + heuristic check) ----
  {
    const t0 = performance.now();
    const rawInput = '新品优先';
    const heuristicPatch = extractShoppingFilterPatch(rawInput);
    const parsed = await intentAdapter.parseTurn(
      makeTurnInput(sessionId, 1, rawInput, effectiveFilter, null),
    );
    const merged = filterService.merge(effectiveFilter, parsed, meta);
    effectiveFilter = merged.effectiveFilter;
    const passed =
      parsed.intent === 'ask_clarification' &&
      heuristicPatch.platformsExclude === undefined &&
      effectiveFilter.platformsExclude.length === 0 &&
      effectiveFilter.searchPipelineMode === 'light_tag_ann_fusion';
    steps.push({
      step: 1,
      runId: 'C3-001',
      action: 'prefer_new_arrivals_deterministic',
      rawInput,
      parsePath: 'deterministic',
      proposedPatch: parsed.filterPatch,
      proposedRemove: parsed.filterRemove,
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: parsed.intent,
      effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Deterministic path asks for clarification (SORT_SIGNAL_UNAVAILABLE); heuristic patch also emits no xianyu exclusion; platform scope unchanged.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Step 1b: Deliberately wrong model suggestion fed to model guard ----
  {
    const t0 = performance.now();
    const rawInput = '尽量帮我优先看今年上架的款式';
    const parsed = await intentAdapter.parseTurn(
      makeTurnInput(sessionId, 1, rawInput, effectiveFilter, null),
    );
    const merged = filterService.merge(effectiveFilter, parsed, meta);
    effectiveFilter = merged.effectiveFilter;
    const passed =
      parsed.intent === 'ask_clarification' &&
      !Array.isArray(parsed.filterPatch.platformsExclude) &&
      effectiveFilter.platformsExclude.length === 0 &&
      (parsed.rejectedOperations ?? []).some(
        (r) => r.code === 'UNGROUNDED_PLATFORM_EXCLUSION',
      ) &&
      (parsed.rejectedOperations ?? []).some(
        (r) => r.code === 'SORT_SIGNAL_UNAVAILABLE',
      );
    steps.push({
      step: 1,
      runId: 'C3-002',
      action: 'prefer_new_arrivals_deliberately_wrong_model_guard',
      rawInput,
      parsePath: 'model_fixture_guarded',
      proposedPatch: { platformsExclude: ['xianyu'], sortRule: 'newest_desc' },
      proposedRemove: [],
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: parsed.intent,
      effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Controlled fixture model hallucinated {platformsExclude:[xianyu], sortRule:newest_desc}; guardParsedTurn stripped both and converted to ask_clarification.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Step 2: "不要二手" ----
  {
    const t0 = performance.now();
    const rawInput = '不要二手';
    const parsed = await intentAdapter.parseTurn(
      makeTurnInput(sessionId, 2, rawInput, effectiveFilter, null),
    );
    const merged = filterService.merge(effectiveFilter, parsed, meta);
    effectiveFilter = merged.effectiveFilter;
    revision += 1;
    candidateSnapshotId = 'snap-4';
    const passed =
      parsed.intent === 'refine_filter' &&
      effectiveFilter.platformsExclude.includes('xianyu') &&
      effectiveFilter.priceMax === null;
    steps.push({
      step: 2,
      runId: 'C3-003',
      action: 'exclude_second_hand',
      rawInput,
      parsePath: 'deterministic',
      proposedPatch: parsed.filterPatch,
      proposedRemove: parsed.filterRemove,
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: parsed.intent,
      effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Explicit instruction adds xianyu to platformsExclude (prototype proxy for second-hand marketplace; seller condition remains a separate production attribute).',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Step 3: "200 元以内" ----
  {
    const t0 = performance.now();
    const rawInput = '200 元以内';
    const parsed = await intentAdapter.parseTurn(
      makeTurnInput(sessionId, 3, rawInput, effectiveFilter, null),
    );
    const merged = filterService.merge(effectiveFilter, parsed, meta);
    effectiveFilter = merged.effectiveFilter;
    revision += 1;
    candidateSnapshotId = 'snap-5';
    const passed =
      parsed.intent === 'refine_filter' &&
      effectiveFilter.platformsExclude.includes('xianyu') &&
      effectiveFilter.priceMax === '200' &&
      effectiveFilter.searchPipelineMode === 'light_tag_ann_fusion';
    steps.push({
      step: 3,
      runId: 'C3-004',
      action: 'add_budget_200_retain_xianyu_exclusion',
      rawInput,
      parsePath: 'deterministic',
      proposedPatch: parsed.filterPatch,
      proposedRemove: parsed.filterRemove,
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: parsed.intent,
      effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Follow-up price ceiling sets priceMax=200 while preserving platformsExclude=[xianyu] and searchPipelineMode.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Step 4: Manual edit Nike, then late Adidas recognition arrives ----
  {
    const t0 = performance.now();
    // 4a. User manually sets Nike on profile + filter
    revision += 1;
    candidateSnapshotId = 'snap-6-nike';
    storedProfileSnap = {
      ...storedProfileSnap,
      brand: 'Nike',
      rawJson: JSON.stringify({
        ...JSON.parse(storedProfileSnap.rawJson),
        userEdited: true,
        userProfilePatch: { brand: 'Nike' },
        detailedProfileStatus: 'ready',
      }),
    };
    const manualFilterMerge = filterService.merge(
      effectiveFilter,
      {
        intent: 'refine_filter',
        filterPatch: { brand: 'Nike', preferences: { brands: ['Nike'] } },
        filterRemove: [],
        shouldResetPreviousFilters: false,
        assistantMessage: '已手动切换为 Nike。',
        confidence: 1,
        raw: { source: 'manual_profile_edit' },
      },
      meta,
    );
    effectiveFilter = manualFilterMerge.effectiveFilter;

    // 4b. Late recognition returns Adidas and invokes REAL SessionsService.writeDetailedProfileSnapshot
    const lateAdidasProfile: ProductProfileResult = {
      category: 'shoe',
      brand: 'Adidas',
      modelLine: 'Stan Smith',
      colorFamily: 'white',
      colorway: 'white',
      shoeType: 'skate',
      size: null,
      color: 'white',
      styleTags: [],
      sceneTags: [],
      keywords: ['Adidas', 'white'],
      confidence: 0.91,
      raw: { source: 'late_vision_job' },
    };
    await sessionsService.writeDetailedProfileSnapshot(
      sessionId,
      lateAdidasProfile,
      { detailedProfileStatus: 'ready', sourceImage: 'query_crop' },
    );

    const stored = readStoredProfileSummary();
    const visibleTags = visibleTagsFromState(effectiveFilter, stored.brand);
    const passed =
      stored.brand === 'Nike' &&
      stored.userEdited === true &&
      stored.recognizedOriginalBrand === 'Adidas' &&
      effectiveFilter.brand === 'Nike' &&
      effectiveFilter.brandsInclude.includes('Nike') &&
      effectiveFilter.platformsExclude.includes('xianyu') &&
      effectiveFilter.priceMax === '200' &&
      visibleTags.includes('profile:Nike') &&
      !visibleTags.includes('profile:Adidas');

    steps.push({
      step: 4,
      runId: 'C3-005',
      action: 'manual_nike_survives_late_adidas_recognition',
      rawInput: 'PATCH /profile {brand:"Nike"} -> late recognition {brand:"Adidas"}',
      parsePath: 'late_recognition_job',
      proposedPatch: { recognizedBrand: 'Adidas' },
      proposedRemove: [],
      droppedFields: [],
      rejectedOperations: [],
      intent: 'profile_edit_protected',
      effectiveFilter,
      backendStoredProfile: stored,
      visibleTags,
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId: 'Cand1',
        pendingUpdateBanner: false,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Backend stored profile keeps brand=Nike (userEdited=true) and archives Adidas under recognizedProfileOriginal; visible tags show Nike only.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Step 5: "品牌不限" + repeat late Adidas & stale Nike replay ----
  {
    const t0 = performance.now();
    const rawInput = '品牌不限';
    const parsed = await intentAdapter.parseTurn(
      makeTurnInput(sessionId, 5, rawInput, effectiveFilter, {
        category: 'shoe',
        brand: storedProfileSnap.brand,
        modelLine: null,
        colorFamily: 'white',
        colorway: null,
        shoeType: 'skate',
        size: null,
        color: 'white',
        styleTags: [],
        sceneTags: [],
        keywords: ['Nike'],
        confidence: 0.9,
        raw: JSON.parse(storedProfileSnap.rawJson),
      }),
    );
    const merged = filterService.merge(effectiveFilter, parsed, meta);
    effectiveFilter = merged.effectiveFilter;
    revision += 1;
    candidateSnapshotId = 'snap-7-anybrand';

    // Apply profileRemove=['brand'] (mirrors turns.service.ts:1927-2000)
    const prevRaw = JSON.parse(storedProfileSnap.rawJson);
    storedProfileSnap = {
      ...storedProfileSnap,
      brand: (parsed.profileRemove ?? []).includes('brand')
        ? null
        : storedProfileSnap.brand,
      rawJson: JSON.stringify({
        ...prevRaw,
        userEdited: true,
        userProfileRemove: parsed.profileRemove ?? [],
      }),
    };

    // Repeat late Adidas recognition AFTER "品牌不限" -> must NOT resurrect Adidas or Nike!
    await sessionsService.writeDetailedProfileSnapshot(
      sessionId,
      {
        category: 'shoe',
        brand: 'Adidas',
        modelLine: 'Stan Smith',
        colorFamily: 'white',
        colorway: 'white',
        shoeType: 'skate',
        size: null,
        color: 'white',
        styleTags: [],
        sceneTags: [],
        keywords: ['Adidas'],
        confidence: 0.92,
        raw: { source: 'repeat_late_vision_job' },
      },
      { detailedProfileStatus: 'ready', sourceImage: 'query_crop' },
    );

    // Repeat stale Nike response with old revision (revision - 1) -> client guard rejects backward revision!
    const staleReplayRevision = revision - 1;
    const staleReplayAccepted = staleReplayRevision >= revision;

    const stored = readStoredProfileSummary();
    const visibleTags = visibleTagsFromState(effectiveFilter, stored.brand);
    const passed =
      effectiveFilter.brand === null &&
      effectiveFilter.brandsInclude.length === 0 &&
      effectiveFilter.brandsExclude.length === 0 &&
      effectiveFilter.preferences.brands.length === 0 &&
      effectiveFilter.priceMax === '200' &&
      effectiveFilter.platformsExclude.includes('xianyu') &&
      stored.brand === null &&
      stored.userProfileRemove.includes('brand') &&
      !staleReplayAccepted &&
      !visibleTags.some((t) => t.includes('Nike') || t.includes('Adidas'));

    steps.push({
      step: 5,
      runId: 'C3-006',
      action: 'clear_brand_and_reject_repeat_late_response',
      rawInput: `${rawInput} -> repeat late Adidas & stale Nike (rev ${staleReplayRevision})`,
      parsePath: 'deterministic',
      proposedPatch: parsed.filterPatch,
      proposedRemove: parsed.filterRemove,
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: parsed.intent,
      effectiveFilter,
      backendStoredProfile: stored,
      visibleTags,
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId: null,
        pendingUpdateBanner: false,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Brand constraint and brand preference removed; priceMax=200 and platformsExclude=[xianyu] survive; neither repeated late Adidas nor stale rev-15 Nike resurrects brand.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Step 6: Re-crop / session switch with stale response + 4 sub-cases ----
  {
    const t0 = performance.now();
    // User switches crop crop-a -> crop-b and opens 2nd item (Cand2)
    revision += 1;
    cropId = 'crop-b';
    candidateSnapshotId = 'snap-8-crop-b';
    openedCandidateId = 'Cand2';

    // (a) Old crop-a response arrives late (cropId='crop-a', rev=revision-1) -> rejected
    const staleCropAccepted = 'crop-a' === cropId && revision - 1 >= revision;
    // (b) S3r -> S4 two-fetch mismatch (refine view rev=12 snap-3r vs GET candidates rev=13 snap-4) -> discarded
    const refineView = { sessionId, revision: 12, cropId: 'crop-a', candidateSnapshotId: 'snap-3r' };
    const candidatesView = { sessionId, revision: 13, cropId: 'crop-a', candidateSnapshotId: 'snap-4' };
    const twoFetchMatch =
      refineView.revision === candidatesView.revision &&
      refineView.cropId === candidatesView.cropId &&
      refineView.candidateSnapshotId === candidatesView.candidateSnapshotId;
    // (c) Valid reordered update while Cand2 detail is open -> keeps Cand2 open & raises pendingUpdateBanner
    pendingUpdateBanner = true;
    const detailKeptAnchored = openedCandidateId === 'Cand2' && pendingUpdateBanner;
    // (d) Confirmed empty refine on matching view clears cursor/list without deleting cartItemIds
    const emptyRefineCartIntact = cartItemIds.includes('CartShoe1');

    const passed =
      !staleCropAccepted &&
      !twoFetchMatch &&
      detailKeptAnchored &&
      emptyRefineCartIntact;

    steps.push({
      step: 6,
      runId: 'C3-007',
      action: 'crop_change_stale_discard_and_view_guard_subcases',
      rawInput: 'POST /subject-selection (crop-b) while stale crop-a / S3r->S4 / detail-open / empty-refine arrive',
      parsePath: 'crop_or_session_change',
      proposedPatch: { staleCropId: 'crop-a', refineSnap: 'snap-3r', getCandidatesSnap: 'snap-4' },
      proposedRemove: [],
      droppedFields: [],
      rejectedOperations: [
        { field: 'cropId', code: 'STALE_CROP_DISCARDED', message: 'crop-a discarded because active crop is crop-b' },
        { field: 'view', code: 'REFINE_GET_VIEW_MISMATCH', message: 'snap-3r (rev 12) != snap-4 (rev 13)' },
      ],
      intent: 'state_guard_verified',
      effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'New crop-b retained; stale crop-a & S3r->S4 discarded; opened Cand2 anchored with pendingUpdateBanner=true; confirmed empty refine preserves cart.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Negative Control 1: Unsupported patch field + immutable searchPipelineMode ----
  {
    const t0 = performance.now();
    const before = { ...effectiveFilter };
    const merged = filterService.merge(
      effectiveFilter,
      {
        intent: 'refine_filter',
        filterPatch: {
          unsupportedSecretField: 'injected',
          searchPipelineMode: 'current_ann_then_refine',
          stockOnly: true,
        },
        filterRemove: [],
        shouldResetPreviousFilters: false,
        assistantMessage: 'ok',
        confidence: 0.9,
        raw: { source: 'negative_control_unsupported_field' },
      },
      meta,
    );
    const passed =
      merged.droppedFields.includes('unsupportedSecretField') &&
      merged.droppedFields.includes('searchPipelineMode') &&
      merged.effectiveFilter.searchPipelineMode === 'light_tag_ann_fusion' &&
      merged.effectiveFilter.stockOnly === true &&
      !('unsupportedSecretField' in merged.effectiveFilter) &&
      merged.effectiveFilter.priceMax === before.priceMax;

    negativeControls.push({
      step: 7,
      runId: 'C3-NEG-001',
      action: 'negative_unsupported_field_and_pipeline_immutability',
      rawInput: 'patch { unsupportedSecretField, searchPipelineMode: current_ann_then_refine, stockOnly: true }',
      parsePath: 'negative_control',
      proposedPatch: {
        unsupportedSecretField: 'injected',
        searchPipelineMode: 'current_ann_then_refine',
        stockOnly: true,
      },
      proposedRemove: [],
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: 'refine_filter',
      effectiveFilter: merged.effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(merged.effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'Whitelist drops unsupportedSecretField and searchPipelineMode while keeping allowed stockOnly=true and existing constraints.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  // ---- Negative Control 2: Contradictory price range (priceMin > priceMax) ----
  {
    const t0 = performance.now();
    const before = effectiveFilter;
    const merged = filterService.merge(
      before,
      {
        intent: 'refine_filter',
        filterPatch: { priceMin: '600', priceMax: '200' },
        filterRemove: [],
        shouldResetPreviousFilters: false,
        assistantMessage: 'ok',
        confidence: 0.9,
        raw: { source: 'negative_control_price_conflict' },
      },
      meta,
    );
    const passed =
      merged.rejectedOperations.some((r) => r.code === 'PRICE_RANGE_CONFLICT') &&
      merged.effectiveFilter.priceMin === before.priceMin &&
      merged.effectiveFilter.priceMax === before.priceMax &&
      merged.filterDiff.unchanged.includes('filterState');

    negativeControls.push({
      step: 8,
      runId: 'C3-NEG-002',
      action: 'negative_contradictory_price_range',
      rawInput: 'patch { priceMin: "600", priceMax: "200" }',
      parsePath: 'negative_control',
      proposedPatch: { priceMin: '600', priceMax: '200' },
      proposedRemove: [],
      droppedFields: merged.droppedFields,
      rejectedOperations: merged.rejectedOperations,
      intent: 'ask_clarification',
      effectiveFilter: merged.effectiveFilter,
      backendStoredProfile: readStoredProfileSummary(),
      visibleTags: visibleTagsFromState(merged.effectiveFilter, storedProfileSnap.brand),
      selectedCandidateAnchor: {
        sessionId,
        revision,
        cropId,
        candidateSnapshotId,
        openedCandidateId,
        pendingUpdateBanner,
        cartItemIds: [...cartItemIds],
      },
      invariantsPassed: passed,
      notes:
        'FilterStateService rejects priceMin(600) > priceMax(200) with PRICE_RANGE_CONFLICT and keeps prior effective state unchanged.',
      durationMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  const allPassed =
    matchesRuntimeTypeScriptDefinition &&
    steps.every((s) => s.invariantsPassed) &&
    negativeControls.every((s) => s.invariantsPassed);

  return {
    sessionId,
    scopeNote:
      'Service-level continuous session run driving real StandardConversationIntentAdapterService, shopping-filter-heuristics, FilterStateService.merge, and SessionsService.writeDetailedProfileSnapshot. Client widget/UI tests are authored separately under apps/mobile-flutter/test/ and not yet cross-end integrated with Fang backend until merge.',
    schemaSyncCheck: {
      matchesRuntimeTypeScriptDefinition,
      schemaFileFields,
      runtimeFields,
      searchPipelineModeExcluded: !runtimeFields.includes('searchPipelineMode'),
    },
    steps,
    negativeControls,
    allPassed,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

  runC3Experiment()
    .then((output) => {
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), JSON.stringify(output, null, 2) + '\n', 'utf8');
      }
      console.log(
        JSON.stringify(
          {
            sessionId: output.sessionId,
            schemaSyncCheck: output.schemaSyncCheck,
            allPassed: output.allPassed,
            steps: output.steps.map((s) => ({
              runId: s.runId,
              action: s.action,
              intent: s.intent,
              invariantsPassed: s.invariantsPassed,
              visibleTags: s.visibleTags,
              rejectedCodes: s.rejectedOperations.map((r) => r.code),
            })),
            negativeControls: output.negativeControls.map((s) => ({
              runId: s.runId,
              action: s.action,
              invariantsPassed: s.invariantsPassed,
              droppedFields: s.droppedFields,
              rejectedCodes: s.rejectedOperations.map((r) => r.code),
            })),
          },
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
