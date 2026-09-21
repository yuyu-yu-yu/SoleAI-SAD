export interface ProductProfileResult {
  category: string;
  brand?: string | null;
  size?: string | null;
  color?: string | null;
  styleTags: string[];
  sceneTags: string[];
  keywords: string[];
  confidence: number;
  raw: Record<string, unknown>;
}

export interface ModelAdapter {
  identifyShoe(input: { assetId: string }): Promise<ProductProfileResult>;
  parseRefineMessage(input: { message: string }): Promise<Record<string, unknown>>;
}
