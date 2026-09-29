import { Injectable } from '@nestjs/common';
import { readFile } from 'fs/promises';
import {
  ProductImageContent,
  ProductImageContentAdapter,
  ProductImageContentInput,
} from './product-image-content-adapter.interface';

@Injectable()
export class StandardProductImageContentAdapterService
  implements ProductImageContentAdapter
{
  async loadImageContent(
    input: ProductImageContentInput,
  ): Promise<ProductImageContent | null> {
    if (input.imageDataBase64) {
      return {
        buffer: Buffer.from(input.imageDataBase64, 'base64'),
        contentType: input.contentType ?? 'image/jpeg',
        filename: input.filename,
      };
    }

    if (input.localImagePath) {
      return {
        buffer: await readFile(input.localImagePath),
        contentType: input.contentType ?? 'image/jpeg',
        filename: input.localImagePath.split(/[\\/]/).pop() ?? input.filename,
      };
    }

    if (!input.imageUrl) return null;
    return this.loadRemoteImage({ ...input, imageUrl: input.imageUrl });
  }

  private async loadRemoteImage(
    input: ProductImageContentInput & { imageUrl: string },
  ): Promise<ProductImageContent | null> {
    try {
      const response = await fetch(input.imageUrl);
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType:
          response.headers.get('content-type') ??
          input.contentType ??
          'image/jpeg',
        filename: input.filename,
      };
    } catch {
      return null;
    }
  }
}
