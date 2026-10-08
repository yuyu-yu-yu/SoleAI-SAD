import { Injectable } from "@nestjs/common";
import { FilterSnapshot } from "@prisma/client";
import { ConversationTurnParseResult } from "../../../adapters/model/model-adapter.interface";
import {
  PRODUCT_SEARCH_PIPELINE_MODES,
  ProductSearchPipelineMode,
} from "../../../adapters/search-provider/search-provider.interface";
import { fromJson, toJsonString } from "../../../common/utils/json";
import {
  normalizePlatformFilterValues,
  normalizePlatformKey,
} from "../../../common/platforms/platform-normalization";
import { normalizeProductCategoryOrNull } from "../../../common/catalog/product-categories";

export interface EffectiveFilterState {
  [key: string]: unknown;
  priceMin: string | null;
  priceMax: string | null;
  platformsInclude: string[];
  platformsExclude: string[];
  excludedProductIds: string[];
  excludedCandidateItemIds: string[];
  sortRule: string;
  stockOnly: boolean;
  freeShippingOnly: boolean;
  urgentDeliveryPreferred: boolean;
  timeConstraintDays: number | null;
  shopType: string | null;
  color: string | null;
  brand: string | null;
  size: string | null;
  categoryScope: string | null;
  searchPipelineMode: ProductSearchPipelineMode;
}

export interface FilterMergeMeta {
  promptVersion: string;
  schemaVersion: string;
  outputSchemaVersion: string;
}

export interface FilterMergeResult {
  effectiveFilter: EffectiveFilterState;
  rawJson: Record<string, unknown>;
  droppedFields: string[];
}

const ALLOWED_PATCH_FIELDS = new Set([
  "priceMin",
  "priceMax",
  "platformsInclude",
  "platformsExclude",
  "excludedProductIds",
  "excludedCandidateItemIds",
  "sortRule",
  "stockOnly",
  "freeShippingOnly",
  "urgentDeliveryPreferred",
  "timeConstraintDays",
  "shopType",
  "color",
  "brand",
  "size",
  "platform",
  "categoryScope",
  "searchPipelineMode",
]);

const SORT_RULE_VALUES = new Set([
  "price_asc",
  "price_desc",
  "relevance_desc",
  "rating_desc",
  "delivery_asc",
]);

@Injectable()
export class FilterStateService {
  defaultState(): EffectiveFilterState {
    return {
      priceMin: null,
      priceMax: null,
      platformsInclude: [],
      platformsExclude: [],
      excludedProductIds: [],
      excludedCandidateItemIds: [],
      sortRule: "relevance_desc",
      stockOnly: false,
      freeShippingOnly: false,
      urgentDeliveryPreferred: false,
      timeConstraintDays: null,
      shopType: null,
      color: null,
      brand: null,
      size: null,
      categoryScope: null,
      searchPipelineMode: "current_ann_then_refine",
    };
  }

  fromSnapshot(
    snapshot: FilterSnapshot | null | undefined,
  ): EffectiveFilterState {
    if (!snapshot) return this.defaultState();
    const raw = fromJson<Record<string, unknown>>(snapshot.rawJson, {});
    return this.normalizeState({
      ...this.defaultState(),
      priceMin: snapshot.priceMin,
      priceMax: snapshot.priceMax,
      timeConstraintDays: snapshot.timeConstraintDays,
      urgentDeliveryPreferred: snapshot.urgentDeliveryPreferred,
      stockOnly: snapshot.stockOnly,
      shopType: snapshot.shopType,
      color: snapshot.color,
      brand: snapshot.brand,
      platformsInclude: snapshot.platform ? [snapshot.platform] : [],
      sortRule: snapshot.sortRule,
      ...raw,
    });
  }

  merge(
    current: EffectiveFilterState,
    parseResult: ConversationTurnParseResult,
    meta: FilterMergeMeta,
  ): FilterMergeResult {
    const state = parseResult.shouldResetPreviousFilters
      ? this.defaultState()
      : this.normalizeState(current);
    const droppedFields: string[] = [];

    for (const field of parseResult.filterRemove) {
      this.removeField(state, field);
    }

    for (const [field, value] of Object.entries(
      parseResult.filterPatch ?? {},
    )) {
      if (!ALLOWED_PATCH_FIELDS.has(field)) {
        droppedFields.push(field);
        continue;
      }
      this.applyField(state, field, value, droppedFields);
    }

    state.platformsInclude = state.platformsInclude.filter(
      (platform) => !state.platformsExclude.includes(platform),
    );

    const effectiveFilter = this.normalizeState(state);
    return {
      effectiveFilter,
      droppedFields,
      rawJson: {
        ...effectiveFilter,
        conversationIntent: parseResult.intent,
        shouldResetPreviousFilters: parseResult.shouldResetPreviousFilters,
        filterPatch: parseResult.filterPatch,
        filterRemove: parseResult.filterRemove,
        droppedFields,
        promptVersion: meta.promptVersion,
        schemaVersion: meta.schemaVersion,
        outputSchemaVersion: meta.outputSchemaVersion,
        parseConfidence: parseResult.confidence,
        parseRaw: parseResult.raw,
      },
    };
  }

  toSnapshotData(input: {
    sessionId: string;
    turnIndex: number;
    effectiveFilter: EffectiveFilterState;
    rawJson: Record<string, unknown>;
  }) {
    const state = this.normalizeState(input.effectiveFilter);
    return {
      sessionId: input.sessionId,
      turnIndex: input.turnIndex,
      priceMin: state.priceMin,
      priceMax: state.priceMax,
      timeConstraintDays: state.timeConstraintDays,
      urgentDeliveryPreferred: state.urgentDeliveryPreferred,
      stockOnly: state.stockOnly,
      shopType: state.shopType,
      color: state.color,
      brand: state.brand,
      platform:
        state.platformsInclude.length === 1 ? state.platformsInclude[0] : null,
      sortRule: state.sortRule,
      rawJson: toJsonString(input.rawJson),
    };
  }

  normalizeState(value: Record<string, unknown>): EffectiveFilterState {
    const defaults = this.defaultState();
    const priceMin = this.toNullableString(value.priceMin);
    const priceMax = this.toNullableString(value.priceMax);
    const platformsInclude = this.toPlatformArray(value.platformsInclude);
    const platformsExclude = this.toPlatformArray(value.platformsExclude);
    const legacyPlatform = this.toPlatform(value.platform);
    if (legacyPlatform && platformsInclude.length === 0)
      platformsInclude.push(legacyPlatform);

    return {
      priceMin,
      priceMax,
      platformsInclude: [...new Set(platformsInclude)],
      platformsExclude: [...new Set(platformsExclude)],
      excludedProductIds: this.toStringArray(value.excludedProductIds),
      excludedCandidateItemIds: this.toStringArray(
        value.excludedCandidateItemIds,
      ),
      sortRule: this.toSortRule(value.sortRule) ?? defaults.sortRule,
      stockOnly: value.stockOnly === true,
      freeShippingOnly: value.freeShippingOnly === true,
      urgentDeliveryPreferred: value.urgentDeliveryPreferred === true,
      timeConstraintDays: this.toNullableInteger(value.timeConstraintDays),
      shopType: this.toNullableString(value.shopType),
      color: this.toNullableString(value.color),
      brand: this.toNullableString(value.brand),
      size: this.toNullableString(value.size),
      categoryScope: normalizeProductCategoryOrNull(value.categoryScope),
      searchPipelineMode:
        this.toSearchPipelineMode(value.searchPipelineMode) ??
        defaults.searchPipelineMode,
    };
  }

  private removeField(state: EffectiveFilterState, field: string) {
    if (field === "platform") {
      state.platformsInclude = [];
      state.platformsExclude = [];
      return;
    }
    if (field === "sortRule") {
      state.sortRule = this.defaultState().sortRule;
      return;
    }
    if (
      field === "stockOnly" ||
      field === "freeShippingOnly" ||
      field === "urgentDeliveryPreferred"
    ) {
      state[field] = false;
      return;
    }
    if (field === "platformsInclude" || field === "platformsExclude") {
      state[field] = [];
      return;
    }
    if (
      field === "excludedProductIds" ||
      field === "excludedCandidateItemIds"
    ) {
      state[field] = [];
      return;
    }
    if (field in state) {
      (state as unknown as Record<string, unknown>)[field] = null;
    }
  }

  private applyField(
    state: EffectiveFilterState,
    field: string,
    value: unknown,
    droppedFields: string[],
  ) {
    if (field === "platform") {
      const platform = this.toPlatform(value);
      if (!platform) {
        droppedFields.push(field);
        return;
      }
      state.platformsInclude = [platform];
      state.platformsExclude = state.platformsExclude.filter(
        (item) => item !== platform,
      );
      return;
    }
    if (field === "platformsInclude") {
      const platforms = this.toPlatformArray(value);
      const platformSet = new Set<string>(platforms);
      state.platformsInclude = platforms;
      state.platformsExclude = state.platformsExclude.filter(
        (platform) => !platformSet.has(platform),
      );
      return;
    }
    if (field === "platformsExclude") {
      state.platformsExclude = [
        ...new Set([...state.platformsExclude, ...this.toPlatformArray(value)]),
      ];
      return;
    }
    if (
      field === "excludedProductIds" ||
      field === "excludedCandidateItemIds"
    ) {
      state[field] = [
        ...new Set([...state[field], ...this.toStringArray(value)]),
      ];
      return;
    }
    if (field === "sortRule") {
      const sortRule = this.toSortRule(value);
      if (!sortRule) {
        droppedFields.push(field);
        return;
      }
      state.sortRule = sortRule;
      return;
    }
    if (field === "searchPipelineMode") {
      const mode = this.toSearchPipelineMode(value);
      if (!mode) {
        droppedFields.push(field);
        return;
      }
      state.searchPipelineMode = mode;
      return;
    }
    if (field === "categoryScope") {
      const category = normalizeProductCategoryOrNull(value);
      if (!category) {
        droppedFields.push(field);
        return;
      }
      state.categoryScope = category;
      return;
    }
    if (
      field === "stockOnly" ||
      field === "freeShippingOnly" ||
      field === "urgentDeliveryPreferred"
    ) {
      state[field] = value === true;
      return;
    }
    if (field === "timeConstraintDays") {
      state.timeConstraintDays = this.toNullableInteger(value);
      return;
    }
    if (
      field === "priceMin" ||
      field === "priceMax" ||
      field === "shopType" ||
      field === "color" ||
      field === "brand" ||
      field === "size"
    ) {
      state[field] = this.toNullableString(value);
    }
  }

  private toNullableString(value: unknown) {
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private toStringArray(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value
      .map((item) => this.toNullableString(item))
      .filter((item): item is string => item !== null);
  }

  private toPlatformArray(value: unknown) {
    return normalizePlatformFilterValues(value);
  }

  private toPlatform(value: unknown) {
    return normalizePlatformKey(value);
  }

  private toSortRule(value: unknown) {
    const sortRule = this.toNullableString(value);
    return sortRule && SORT_RULE_VALUES.has(sortRule) ? sortRule : null;
  }

  private toSearchPipelineMode(
    value: unknown,
  ): ProductSearchPipelineMode | null {
    const mode = this.toNullableString(value);
    return mode &&
      PRODUCT_SEARCH_PIPELINE_MODES.includes(mode as ProductSearchPipelineMode)
      ? (mode as ProductSearchPipelineMode)
      : null;
  }

  private toNullableInteger(value: unknown) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isInteger(parsed) ? parsed : null;
    }
    return null;
  }
}
