import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { assertSessionAccess } from '../../../common/http/operation-context.util';
import { fromJson } from '../../../common/utils/json';
import {
  OfferQuoteService, OfferScopeKey, IngestOfferObservationInput,
  MAX_HANDOFF_RECHECK_TIMEOUT_MS,
} from '../../product-pool/application/offer-quote.service';

type Obj = Record<string, unknown>;
const record = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const validId = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 128 && v.trim().length > 0;
const fen = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1e10;
const scopeFields = ['sellerId','skuId','deliveryContext'] as const;
const date = (s: unknown): s is string => typeof s === 'string' &&
  /T.*(Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));

// Server configuration only. Never resolve a user-supplied URL or follow a redirect.
@Injectable()
export class SellerGateway {
  async fetchLatestOffer(key: OfferScopeKey): Promise<IngestOfferObservationInput | null> {
    const target = process.env.A3_SELLER_QUOTE_URL?.trim();
    if (!target) return null;
    const url = new URL(target);
    if (url.username || url.password || !(url.protocol === 'https:' ||
        (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
      throw new Error('INVALID_SELLER_ENDPOINT');
    }
    const response = await fetch(url, {
      method:'POST',redirect:'error',headers:{'content-type':'application/json'},
      body:JSON.stringify(key),signal:AbortSignal.timeout(MAX_HANDOFF_RECHECK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('SELLER_UNAVAILABLE');
    const value = record(await response.json());
    for (const field of Object.keys(key) as (keyof OfferScopeKey)[]) {
      if (value[field] !== key[field]) throw new Error('QUOTE_SCOPE_MISMATCH');
    }
    const {eventId,productPriceFen,shippingFen,mandatoryFeesFen,discountFen,
      stockStatus,observedPriceAt,observedStockAt,isPromo,promoEndsAt,sellerDeadlineAt} = value;
    if (!validId(eventId) || !fen(productPriceFen) ||
        !(shippingFen===null || fen(shippingFen)) || !fen(mandatoryFeesFen) || !fen(discountFen) ||
        discountFen>productPriceFen+(shippingFen??0)+mandatoryFeesFen ||
        !(stockStatus==='in_stock'||stockStatus==='out_of_stock'||stockStatus==='unknown') ||
        !date(observedPriceAt) || !date(observedStockAt) ||
        Math.max(Date.parse(observedPriceAt),Date.parse(observedStockAt))>Date.now() ||
        typeof isPromo!=='boolean' || (isPromo && !date(promoEndsAt)) ||
        (promoEndsAt!=null && !date(promoEndsAt)) || (sellerDeadlineAt!=null && !date(sellerDeadlineAt)) ||
        typeof value.variantMatched!=='boolean'||typeof value.conditionMatched!=='boolean') {
      throw new Error('INVALID_SELLER_RESPONSE');
    }
    return {...key,source:'sid_seller_v1',eventId,productPriceFen,shippingFen,
      mandatoryFeesFen,discountFen,stockStatus,observedPriceAt,observedStockAt,
      isPromo,promoEndsAt:date(promoEndsAt)?promoEndsAt:null,
      sellerDeadlineAt:date(sellerDeadlineAt)?sellerDeadlineAt:null,
      variantMatched:value.variantMatched,conditionMatched:value.conditionMatched};
  }
}

@Injectable()
export class HandoffService {
  constructor(private readonly db: PrismaService, private readonly quotes: OfferQuoteService,
              private readonly gateway: SellerGateway) {}

  async check(candidateItemId:string,userId:string|null) {
    const item=await this.db.candidateItem.findUnique({where:{id:candidateItemId},
      include:{snapshot:{select:{session:{select:{id:true,userId:true}}}}}});
    if(!item) throw new NotFoundException('CANDIDATE_ITEM_NOT_FOUND');
    assertSessionAccess(item.snapshot.session,userId);
    const identity={candidateItemId,platform:item.platformName,productUrl:item.productUrl};
    const stop=(reason:string,action:'review'|'blocked'='blocked')=>
      ({...identity,action,reason,deliveredTotalFen:null});
    const {productId}=record(fromJson(item.normalizedAttributesJson,{}));
    const stored=record(fromJson(item.rawPayloadJson,{}));
    const scope=record(record(stored.productRawPayload).offerScope);
    if(!validId(productId) || item.currency!=='CNY') return stop('NO_SCOPE','review');
    const product=await this.db.product.findUnique({where:{id:productId}});
    if(!product || product.platform!==item.platformName || product.productUrl!==item.productUrl ||
       product.currency!==item.currency) return stop('LISTING_CHANGED');
    if(product.stockStatus==='out_of_stock') return stop('OUT_OF_STOCK');
    const latest=record(record(fromJson(product.rawPayloadJson,{})).offerScope);
    const {sellerId,skuId,deliveryContext}=scope;
    if(!validId(sellerId)||!validId(skuId)||!validId(deliveryContext)) return stop('NO_SCOPE','review');
    if(scopeFields.some(k=>scope[k]!==latest[k])) return stop('LISTING_CHANGED');
    const key={productId,sellerId,skuId,currency:item.currency,deliveryContext};
    const result=await this.quotes.evaluateHandoffWithRecheck(key,this.gateway);
    const check=await this.db.product.findUnique({where:{id:productId},select:{rowVersion:true,updatedAt:true}});
    if(!check || check.rowVersion!==product.rowVersion ||
       check.updatedAt.getTime()!==product.updatedAt.getTime()) return stop('LISTING_CHANGED');
    if(result.ineligibleReasons.some(r=>r.startsWith('EQUAL_TIMESTAMP_')))
      return stop('CONFLICTING_OBSERVATIONS','review');
    if(result.stockStatus==='out_of_stock') return stop('OUT_OF_STOCK');
    if(result.ineligibleReasons.some(r=>r==='VARIANT_MISMATCH'||r==='CONDITION_MISMATCH'))
      return stop('LISTING_CHANGED');
    if(!result.eligibleForComparison || result.deliveredTotalFen===null ||
        !result.expiresAt || Date.parse(result.expiresAt)<=Date.now())
      return stop(result.recheckTimedOut?'TIMEOUT':result.ineligibleReasons.at(-1)??'UNVERIFIED','review');
    return {...identity,action:'confirm',currency:item.currency,skuId,deliveryContext,
      deliveredTotalFen:result.deliveredTotalFen,expiresAt:result.expiresAt,
      observedPriceAt:result.observedPriceAt,observedStockAt:result.observedStockAt};
  }
}
