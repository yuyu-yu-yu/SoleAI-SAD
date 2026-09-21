import { Body, Controller, Post } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { AssetsService } from '../application/assets.service';
import { CreateImageAssetDto } from '../dto/create-image-asset.dto';

@Controller('api/v1/assets')
export class AssetsController {
  constructor(private readonly assetsService: AssetsService) {}

  @Post('images')
  async createImageAsset(@Body() dto: CreateImageAssetDto) {
    return ok(await this.assetsService.createImageAsset(dto));
  }
}
