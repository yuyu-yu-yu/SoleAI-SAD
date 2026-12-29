import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../persistence/prisma/prisma.service';

const CATALOG_STATE_ID = 'default';

@Injectable()
export class CatalogRevisionService {
  constructor(private readonly prisma: PrismaService) {}

  async getRevision(tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx ?? this.prisma;
    const row = await client.catalogState.findUnique({
      where: { id: CATALOG_STATE_ID },
      select: { revision: true },
    });
    if (row) return row.revision;
    const created = await client.catalogState.upsert({
      where: { id: CATALOG_STATE_ID },
      update: {},
      create: { id: CATALOG_STATE_ID, revision: 1 },
      select: { revision: true },
    });
    return created.revision;
  }

  async bumpRevision(
    tx: Prisma.TransactionClient,
    _reason?: string,
  ): Promise<number> {
    const updated = await tx.catalogState.upsert({
      where: { id: CATALOG_STATE_ID },
      update: { revision: { increment: 1 } },
      create: { id: CATALOG_STATE_ID, revision: 2 },
      select: { revision: true },
    });
    return updated.revision;
  }

  async setRevisionForTest(revision: number): Promise<number> {
    const updated = await this.prisma.catalogState.upsert({
      where: { id: CATALOG_STATE_ID },
      update: { revision },
      create: { id: CATALOG_STATE_ID, revision },
      select: { revision: true },
    });
    return updated.revision;
  }
}
