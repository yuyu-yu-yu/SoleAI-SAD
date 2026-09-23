export const MODEL_ADAPTER = Symbol('MODEL_ADAPTER');

export interface ProductProfileResult {
  category: string;
  brand?: string | null;
  modelLine?: string | null;
  colorFamily?: string | null;
  colorway?: string | null;
  shoeType?: string | null;
  size?: string | null;
  color?: string | null;
  styleTags: string[];
  sceneTags: string[];
  keywords: string[];
  confidence: number;
  raw: Record<string, unknown>;
}

export interface ProductTagResult {
  category: string;
  brand?: string | null;
  modelLine?: string | null;
  colorFamily?: string | null;
  colorway?: string | null;
  shoeType?: string | null;
  keywords: string[];
  confidence: number;
  raw: Record<string, unknown>;
}

export interface ProductTagInput {
  title: string;
  platform?: string;
  brandHint?: string | null;
  imageUrl?: string | null;
  rawPayload?: Record<string, unknown>;
}

export interface CandidateVisualVerificationInput {
  queryProfile: ProductProfileResult;
  candidate: {
    title: string;
    brand?: string | null;
    modelLine?: string | null;
    colorFamily?: string | null;
    colorway?: string | null;
    imageUrl?: string | null;
  };
}

export interface CandidateVisualVerificationResult {
  sameProduct: boolean;
  sameColorway: boolean;
  confidence: number;
  raw: Record<string, unknown>;
}

export interface ModelAdapter {
  identifyShoe(input: { assetId: string }): Promise<ProductProfileResult>;
  parseRefineMessage(input: { message: string }): Promise<Record<string, unknown>>;
  tagProduct(input: ProductTagInput): Promise<ProductTagResult>;
  verifyCandidateVisualMatch(
    input: CandidateVisualVerificationInput,
  ): Promise<CandidateVisualVerificationResult>;
}
