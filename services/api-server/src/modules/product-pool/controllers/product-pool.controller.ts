import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Post,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ok } from '../../../common/dto/api-response.dto';
import { ProductPoolService } from '../application/product-pool.service';
import { ImportProductsDto } from '../dto/import-products.dto';

@Controller('api/v1/product-pool')
export class ProductPoolController {
  constructor(
    private readonly productPoolService: ProductPoolService,
    private readonly config: ConfigService,
  ) {}

  @Post('import')
  async importProducts(
    @Body() dto: ImportProductsDto,
    @Headers('x-maintenance-token') maintenanceToken?: string,
  ) {
    this.assertMaintenanceToken(maintenanceToken);
    return ok(await this.productPoolService.importProducts(dto));
  }

  @Get('stats')
  async getStats() {
    return ok(await this.productPoolService.getStats());
  }

  @Post('embeddings/rebuild')
  async rebuildEmbeddings(
    @Headers('x-maintenance-token') maintenanceToken?: string,
    @Query('limit') limit?: string,
  ) {
    this.assertMaintenanceToken(maintenanceToken);
    return ok(
      await this.productPoolService.rebuildEmbeddings({
        limit: this.parsePositiveInteger(limit),
      }),
    );
  }

  @Post('batches/delete')
  async deleteImportBatch(
    @Headers('x-maintenance-token') maintenanceToken: string | undefined,
    @Body() body: { batchId?: string; batchSource?: string; dryRun?: boolean },
  ) {
    this.assertMaintenanceToken(maintenanceToken);
    return ok(await this.productPoolService.deleteImportBatch(body ?? {}));
  }

  @Post('ann/diagnose')
  async diagnoseAnn(
    @Headers('x-maintenance-token') maintenanceToken: string | undefined,
    @Body()
    body: {
      assetId?: string;
      imageUrl?: string;
      textHint?: string;
      topK?: number;
      minScore?: number;
    },
  ) {
    this.assertMaintenanceToken(maintenanceToken);
    return ok(await this.productPoolService.diagnoseAnn(body ?? {}));
  }

  @Get('products')
  async listProducts() {
    return ok(await this.productPoolService.listProducts());
  }

  private assertMaintenanceToken(maintenanceToken?: string) {
    const expected = process.env.MAINTENANCE_API_TOKEN;
    const allowMockProviders =
      this.config.get<boolean>('runtime.allowMockProviders') === true;
    if (!expected && allowMockProviders) return;
    if (!expected) throw new ForbiddenException('MAINTENANCE_API_TOKEN_REQUIRED');
    if (maintenanceToken !== expected) {
      throw new ForbiddenException('MAINTENANCE_TOKEN_INVALID');
    }
  }

  private parsePositiveInteger(value?: string) {
    if (!value) return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
}
