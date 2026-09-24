export const SEARCH_PROVIDER = 'SEARCH_PROVIDER';
import { ProductProfileResult } from '../model/model-adapter.interface';

export const SEARCH_PROVIDER = Symbol('SEARCH_PROVIDER');

export interface CandidateSeed {
  title: string;
  platformName: string;
  amount: string;
  currency: string;
  shopName: string;
  shopType: string;
  stockStatus: 'in_stock' | 'out_of_stock' | 'unknown';
  coverImageUrl: string;
  productUrl: string;
  matchSummary: Record<string, unknown>;
  normalizedAttributes: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
  recommendationReason: string[];
}

export interface SearchProvider {
  searchShoes(input: {
    keywords: string[];
    filters?: Record<string, unknown>;
    profile?: ProductProfileResult | null;
    queryEmbedding?: number[];
    assetId?: string;
  }): Promise<CandidateSeed[]>;
}
