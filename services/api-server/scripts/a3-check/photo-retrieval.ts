import { readFileSync, writeFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../src/persistence/prisma/prisma.service';
import { AnnSearchService } from '../../src/modules/product-pool/application/ann-search.service';
import { createIsolatedSqliteDb, seedSyntheticShoeProducts } from '../a3-fang/common-harness';

async function run() {
  const rows = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { id:string; v:number[]; roi:number }[];
  const gallery = rows.filter(r => r.roi === 1);
  const dimension = gallery[0].v.length;
  const provider = 'apple-vision-feature-print-v2';
  if (gallery.length!==8 || rows.length!==16 || rows.some(r=>r.v.length!==dimension)) throw Error('Unexpected dataset');
  const db = createIsolatedSqliteDb('photo');
  const prisma = new PrismaService({datasourceUrl:db.databaseUrl});
  try {
    await seedSyntheticShoeProducts(prisma, gallery.map(r=>({id:r.id,platform:'taobao',price:'100'})));
    await prisma.productImageEmbedding.deleteMany();
    for (const r of gallery) {
      await prisma.productImageEmbedding.create({data:{
        id:r.id,productId:r.id,imageRole:'main',embeddingKind:'visual',provider,modelName:provider,
        dimension,vectorJson:JSON.stringify(r.v),vectorHash:'local-'+r.id,qualityScore:1,
      }});
    }
    const ann = new AnnSearchService(prisma,new ConfigService({embedding:{provider,dimension}}));
    const runs = [];
    for (const r of rows.filter(r=>r.roi!==1)) {
      const t=performance.now();
      const ranked = await ann.search({queryVector:r.v,embeddingKind:'visual',topK:8,minScore:0});
      if (ranked.length!==8) throw Error('Incomplete gallery');
      runs.push({expected:r.id,roi:r.roi,rank:ranked.findIndex(x=>x.productId===r.id)+1,
        serviceMs:+(performance.now()-t).toFixed(3),ranked:ranked.map(x=>[x.productId,x.rawScore])});
    }
    const report = {provider,dimension,task:'same image, center ROI to full source, 4 photos + 4 project cards',
      gallery:gallery.length,top1:runs.filter(r=>r.rank===1).length,queries:runs.length,runs};
    writeFileSync(process.argv[3],JSON.stringify(report,null,2)+'\n');
    console.log({dimension,top1:report.top1,ranks:runs.map(r=>r.rank)});
  } finally { await prisma.$disconnect();db.cleanup(); }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
