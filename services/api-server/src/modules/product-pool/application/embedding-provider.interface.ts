export interface EmbeddingResult {
  provider: string;
  modelName: string;
  dimension: number;
  vector: number[];
  vectorHash: string;
}

export interface EmbeddingInput {
  text: string;
  imageUrl?: string | null;
  tags?: Record<string, unknown>;
}

export interface EmbeddingProvider {
  embed(input: EmbeddingInput): Promise<EmbeddingResult>;
}
