import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { PrismaService } from '../../src/persistence/prisma/prisma.service';
export const scope = {sellerId:'store-A',skuId:'42',deliveryContext:'Shanghai'};
export async function startSeller(db:PrismaService) {
  const server=createServer(async (req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    const key=JSON.parse(body);
    const id=key.productId;
    if (id==='q-timeout') await new Promise(resolve=>setTimeout(resolve,2350));
    if (id==='q-changed') await db.product.update({where:{id},data:{rowVersion:{increment:1}}});
    if (id==='q-error') {res.writeHead(503);res.end();return;}
    const now=new Date(Date.now()-(id==='q-expired'?61000:0)).toISOString();
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({...key,skuId:id==='q-wrong'?'39':key.skuId,
      eventId:'evt-'+id,productPriceFen:18400,shippingFen:id==='q-ship'?null:1000,
      mandatoryFeesFen:0,discountFen:0,stockStatus:id==='q-oos'?'out_of_stock':'in_stock',
      observedPriceAt:now,observedStockAt:now,variantMatched:true,conditionMatched:true,isPromo:false}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const endpoint='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/quote';
  process.env.A3_SELLER_QUOTE_URL=endpoint;
  const native=globalThis.fetch;
  globalThis.fetch=async (input,init)=>{
    if(String(input)!==endpoint) throw Error('Only the local seller fixture is allowed');
    return native(input,init);
  };
  return server;
}
export async function seedHandoff(db:PrismaService){
  await db.product.update({where:{id:'Tao'},data:{rawPayloadJson:JSON.stringify({offerScope:scope})}});
  for (const suffix of ['missing','timeout','changed','expired','wrong','error','oos','ship','same']){
    const id='q-'+suffix;
    const productUrl='https://example.invalid/p/'+id;
    const payload=suffix==='missing'?{}:{offerScope:scope};
    await db.product.create({data:{id,platform:'taobao',priceAmount:'189',title:id,currency:'CNY',
      stockStatus:'in_stock',productUrl,rawPayloadJson:JSON.stringify(payload)}});
    await db.candidateItem.create({data:{id,snapshotId:'snap-s-quote',platformName:'taobao',amount:'189',
      currency:'CNY',title:id,stockStatus:'in_stock',productUrl,
      normalizedAttributesJson:JSON.stringify({productId:id}),
      rawPayloadJson:JSON.stringify({productRawPayload:payload})}});
  }
}
