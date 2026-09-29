import { Inject, Injectable } from '@nestjs/common';
import { EMBEDDING_PROVIDER } from './embedding.constants';
import { EmbeddingProvider } from './embedding-provider.interface';
import {
  IMAGE_EMBEDDING_PREPROCESSOR,
  ImageEmbeddingPreprocessor,
} from './image-embedding-preprocessor.interface';
import {
  SearchQueryEmbeddingAdapter,
  SearchQueryEmbeddingInput,
} from './search-query-embedding-adapter.interface';

@Injectable()
export class StandardSearchQueryEmbeddingAdapterService
  implements SearchQueryEmbeddingAdapter
{
  constructor(
    @Inject(EMBEDDING_PROVIDER)
    private readonly embeddingProvider: EmbeddingProvider,
    @Inject(IMAGE_EMBEDDING_PREPROCESSOR)
    private readonly imagePreprocessor: ImageEmbeddingPreprocessor,
  ) {}

  async buildQueryEmbedding(input: SearchQueryEmbeddingInput): Promise<number[]> {
    const textHint = [
      input.profile.category,
      input.profile.brand,
      input.profile.modelLine,
      input.profile.colorFamily,
      input.profile.colorway,
      input.profile.shoeType,
      input.profile.color,
      ...input.keywords,
    ]
      .filter(Boolean)
      .join(' ');

    const tags = input.profile.raw ?? {};
    const embedding =
      input.queryImageUrl && !input.queryImageUrl.startsWith('mock://')
        ? await this.embedQueryImage(input.queryImageUrl, textHint, tags)
        : await this.embeddingProvider.embedText({ text: textHint, tags });
    return embedding.vector;
  }

  private async embedQueryImage(
    imageUrl: string,
    textHint: string,
    tags: Record<string, unknown>,
  ) {
    const preprocessed = await this.imagePreprocessor.preprocess({
      imageUrl,
      role: 'query',
      tags,
    });

    return this.embeddingProvider.embedImage({
      imageUrl: preprocessed.embeddingImageUrl,
      textHint,
      tags: {
        ...tags,
        embeddingPreprocess: {
          strategy: preprocessed.strategy,
          usedOriginalImage: preprocessed.usedOriginalImage,
          metadata: preprocessed.metadata,
        },
      },
    });
  }
}
