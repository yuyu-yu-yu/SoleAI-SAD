import { Body, Controller, Get, Post } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { ProductPoolService } from '../application/product-pool.service';

@Controller('api/v1/product-pool')
export class ProductPoolController {
  constructor(private readonly productPoolService: ProductPoolService) {}

  @Post('import')
  async importProducts(@Body() payload: unknown) {
    return ok(await this.productPoolService.importProducts(payload));
  }

  @Get('stats')
  async getStats() {
    return ok(await this.productPoolService.getStats());
  }

  @Get('products')
  async listProducts() {
    return ok(await this.productPoolService.listProducts());
  }
}
