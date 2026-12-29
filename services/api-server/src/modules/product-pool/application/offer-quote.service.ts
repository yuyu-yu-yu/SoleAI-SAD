import { Injectable } from '@nestjs/common';
import { OfferObservation } from '@prisma/client';
import { createId } from '../../../common/utils/id';
import { PrismaService } from '../../../persistence/prisma/prisma.service';

export const REGULAR_QUOTE_WINDOW_MS = 15 * 60 * 1000;
export const PROMO_QUOTE_WINDOW_MS = 2 * 60 * 1000;
export const HANDOFF_QUOTE_WINDOW_MS = 60 * 1000;
export const MAX_HANDOFF_RECHECK_TIMEOUT_MS = 2000;

export interface OfferScopeKey {
  productId: string;
  sellerId: string;
  skuId: string;
  currency: string;
  deliveryContext: string;
}

export interface IngestOfferObservationInput extends OfferScopeKey {
  source: string;
  eventId: string;
  productPriceFen: number;
  shippingFen: number | null;
  mandatoryFeesFen?: number;
  discountFen?: number;
  stockStatus: 'in_stock' | 'out_of_stock' | 'unknown';
  variantMatched?: boolean;
  conditionMatched?: boolean;
  isPromo?: boolean;
  observedPriceAt: Date | string;
  observedStockAt: Date | string;
  promoEndsAt?: Date | string | null;
  sellerDeadlineAt?: Date | string | null;
  collectedAt?: Date | string;
}

export interface LocalSellerOfferAdapter {
  fetchLatestOffer(
    key: OfferScopeKey,
  ): Promise<IngestOfferObservationInput | null>;
}

export interface EvaluatedOfferQuote {
  key: OfferScopeKey;
  found: boolean;
  displayMode: 'eligible_delivered_quote' | 'dated_reference' | 'unavailable';
  eligibleForComparison: boolean;
  recheckRequired: boolean;
  expired: boolean;
  recheckTimedOut?: boolean;
  deliveredTotalFen: number | null;
  productPriceFen: number | null;
  shippingFen: number | null;
  mandatoryFeesFen: number | null;
  discountFen: number | null;
  stockStatus: string | null;
  isPromo: boolean;
  observedPriceAt: string | null;
  observedStockAt: string | null;
  expiresAt: string | null;
  evaluatedAt: string;
  ineligibleReasons: string[];
  historyCount: number;
}

export interface OfferComparisonDecision {
  evaluatedAt: string;
  context: 'browse' | 'handoff';
  lowestEligibleOffer: EvaluatedOfferQuote | null;
  eligibleOffers: EvaluatedOfferQuote[];
  datedReferenceOffers: EvaluatedOfferQuote[];
}

@Injectable()
export class OfferQuoteService {
  constructor(private readonly prisma: PrismaService) {}

  async ingestObservation(input: IngestOfferObservationInput): Promise<{
    deduplicated: boolean;
    observation: OfferObservation;
  }> {
    this.assertIntegerFen(input.productPriceFen, 'productPriceFen');
    if (input.shippingFen !== null) {
      this.assertIntegerFen(input.shippingFen, 'shippingFen');
    }
    const mandatoryFeesFen = input.mandatoryFeesFen ?? 0;
    const discountFen = input.discountFen ?? 0;
    this.assertIntegerFen(mandatoryFeesFen, 'mandatoryFeesFen');
    this.assertIntegerFen(discountFen, 'discountFen');

    const existing = await this.prisma.offerObservation.findUnique({
      where: {
        source_eventId: {
          source: input.source,
          eventId: input.eventId,
        },
      },
    });
    if (existing) {
      return { deduplicated: true, observation: existing };
    }

    // One immutable result per provider event, including simultaneous retries.
    const id = createId('offer_obs');
    const observation = await this.prisma.offerObservation.upsert({
      where: {source_eventId: {source:input.source,eventId:input.eventId}},
      update: {eventId:input.eventId},
      create: {
        id,
        productId: input.productId,
        sellerId: input.sellerId,
        skuId: input.skuId,
        currency: input.currency,
        deliveryContext: input.deliveryContext,
        source: input.source,
        eventId: input.eventId,
        productPriceFen: input.productPriceFen,
        shippingFen: input.shippingFen,
        mandatoryFeesFen,
        discountFen,
        stockStatus: input.stockStatus,
        variantMatched: input.variantMatched ?? true,
        conditionMatched: input.conditionMatched ?? true,
        isPromo: input.isPromo ?? false,
        observedPriceAt: this.toDate(input.observedPriceAt),
        observedStockAt: this.toDate(input.observedStockAt),
        promoEndsAt: input.promoEndsAt ? this.toDate(input.promoEndsAt) : null,
        sellerDeadlineAt: input.sellerDeadlineAt
          ? this.toDate(input.sellerDeadlineAt)
          : null,
        collectedAt: input.collectedAt
          ? this.toDate(input.collectedAt)
          : new Date(),
      },
    });

    return { deduplicated: observation.id !== id, observation };
  }

  async evaluateOffer(
    key: OfferScopeKey,
    options: {
      context?: 'browse' | 'handoff';
      nowMs?: number;
    } = {},
  ): Promise<EvaluatedOfferQuote> {
    const context = options.context ?? 'browse';
    const nowMs = options.nowMs ?? Date.now();
    const evaluatedAt = new Date(nowMs).toISOString();

    const rows = await this.prisma.offerObservation.findMany({
      where: {
        productId: key.productId,
        sellerId: key.sellerId,
        skuId: key.skuId,
        currency: key.currency,
        deliveryContext: key.deliveryContext,
      },
      orderBy: [{ collectedAt: 'asc' }, { id: 'asc' }],
    });

    if (rows.length === 0) {
      return {
        key,
        found: false,
        displayMode: 'unavailable',
        eligibleForComparison: false,
        recheckRequired: false,
        expired: false,
        deliveredTotalFen: null,
        productPriceFen: null,
        shippingFen: null,
        mandatoryFeesFen: null,
        discountFen: null,
        stockStatus: null,
        isPromo: false,
        observedPriceAt: null,
        observedStockAt: null,
        expiresAt: null,
        evaluatedAt,
        ineligibleReasons: ['NO_OBSERVATION'],
        historyCount: 0,
      };
    }

    // Latest price observation by observedPriceAt (detecting equal-timestamp conflicts).
    const maxPriceTime = Math.max(
      ...rows.map((row) => row.observedPriceAt.getTime()),
    );
    const latestPriceRows = rows.filter(
      (row) => row.observedPriceAt.getTime() === maxPriceTime,
    );
    const priceConflict = this.hasPriceConflict(latestPriceRows);
    const latestPriceRow = latestPriceRows[latestPriceRows.length - 1];

    // Latest stock observation by observedStockAt (detecting equal-timestamp conflicts).
    // Older late arrivals with in_stock cannot overwrite a newer out_of_stock observation!
    const maxStockTime = Math.max(
      ...rows.map((row) => row.observedStockAt.getTime()),
    );
    const latestStockRows = rows.filter(
      (row) => row.observedStockAt.getTime() === maxStockTime,
    );
    const stockConflict = this.hasStockConflict(latestStockRows);
    const latestStockRow = latestStockRows[latestStockRows.length - 1];

    const recheckRequired = priceConflict || stockConflict;
    const effectiveStockStatus = latestStockRow.stockStatus;
    const effectiveIsPromo = latestPriceRow.isPromo;
    const baseObservedMs = Math.min(maxPriceTime, maxStockTime);
    const windowMs =
      context === 'handoff'
        ? HANDOFF_QUOTE_WINDOW_MS
        : effectiveIsPromo
          ? PROMO_QUOTE_WINDOW_MS
          : REGULAR_QUOTE_WINDOW_MS;

    const expiryCandidates = [baseObservedMs + windowMs];
    if (latestPriceRow.promoEndsAt) {
      expiryCandidates.push(latestPriceRow.promoEndsAt.getTime());
    }
    if (latestPriceRow.sellerDeadlineAt) {
      expiryCandidates.push(latestPriceRow.sellerDeadlineAt.getTime());
    }
    if (latestStockRow.sellerDeadlineAt) {
      expiryCandidates.push(latestStockRow.sellerDeadlineAt.getTime());
    }
    const expiresAtMs = Math.min(...expiryCandidates);
    // Exact boundary rule: now >= expiresAt is treated as expired.
    const expired = nowMs >= expiresAtMs;

    const ineligibleReasons: string[] = [];
    if (priceConflict) ineligibleReasons.push('EQUAL_TIMESTAMP_PRICE_CONFLICT');
    if (stockConflict) ineligibleReasons.push('EQUAL_TIMESTAMP_STOCK_CONFLICT');
    if (expired) ineligibleReasons.push('QUOTE_EXPIRED');
    if (effectiveStockStatus !== 'in_stock') {
      ineligibleReasons.push(`STOCK_${effectiveStockStatus.toUpperCase()}`);
    }
    if (!latestPriceRow.variantMatched) {
      ineligibleReasons.push('VARIANT_MISMATCH');
    }
    if (!latestPriceRow.conditionMatched) {
      ineligibleReasons.push('CONDITION_MISMATCH');
    }
    if (latestPriceRow.shippingFen === null) {
      ineligibleReasons.push('SHIPPING_UNKNOWN');
    }

    const deliveredTotalFen =
      !recheckRequired && latestPriceRow.shippingFen !== null
        ? latestPriceRow.productPriceFen +
          latestPriceRow.shippingFen +
          latestPriceRow.mandatoryFeesFen -
          latestPriceRow.discountFen
        : null;

    const eligible =
      ineligibleReasons.length === 0 && deliveredTotalFen !== null;

    return {
      key,
      found: true,
      displayMode: eligible ? 'eligible_delivered_quote' : 'dated_reference',
      eligibleForComparison: eligible,
      recheckRequired,
      expired,
      deliveredTotalFen,
      productPriceFen: latestPriceRow.productPriceFen,
      shippingFen: latestPriceRow.shippingFen,
      mandatoryFeesFen: latestPriceRow.mandatoryFeesFen,
      discountFen: latestPriceRow.discountFen,
      stockStatus: effectiveStockStatus,
      isPromo: effectiveIsPromo,
      observedPriceAt: latestPriceRow.observedPriceAt.toISOString(),
      observedStockAt: latestStockRow.observedStockAt.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      evaluatedAt,
      ineligibleReasons,
      historyCount: rows.length,
    };
  }

  async evaluateHandoffWithRecheck(
    key: OfferScopeKey,
    sellerAdapter: LocalSellerOfferAdapter,
    options: {
      nowMs?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<EvaluatedOfferQuote> {
    const nowMs = options.nowMs ?? Date.now();
    const initial = await this.evaluateOffer(key, {
      context: 'handoff',
      nowMs,
    });
    if (initial.eligibleForComparison) {
      return initial;
    }

    const boundedTimeoutMs = Math.max(
      1,
      Math.min(
        options.timeoutMs ?? MAX_HANDOFF_RECHECK_TIMEOUT_MS,
        MAX_HANDOFF_RECHECK_TIMEOUT_MS,
      ),
    );
    let timedOut = false;
    let freshObservation: IngestOfferObservationInput | null = null;
    try {
      freshObservation = await new Promise<IngestOfferObservationInput | null>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, boundedTimeoutMs);
          timer.unref?.();

          sellerAdapter
            .fetchLatestOffer(key)
            .then((result) => {
              clearTimeout(timer);
              resolve(result);
            })
            .catch((err) => {
              clearTimeout(timer);
              reject(err);
            });
        },
      );
    } catch {
      return {
        ...initial,
        displayMode: initial.found ? 'dated_reference' : 'unavailable',
        eligibleForComparison: false,
        recheckTimedOut: false,
        ineligibleReasons: [
          ...new Set([...initial.ineligibleReasons, 'RECHECK_FAILED']),
        ],
      };
    }

    if (timedOut || !freshObservation) {
      return {
        ...initial,
        displayMode: initial.found ? 'dated_reference' : 'unavailable',
        eligibleForComparison: false,
        recheckTimedOut: timedOut,
        ineligibleReasons: [
          ...new Set([
            ...initial.ineligibleReasons,
            timedOut ? 'HANDOFF_RECHECK_TIMEOUT' : 'RECHECK_NO_DATA',
          ]),
        ],
      };
    }

    if ((Object.keys(key) as (keyof OfferScopeKey)[]).some(k => key[k] !== freshObservation![k])) {
      return { ...initial, eligibleForComparison:false, ineligibleReasons:['QUOTE_SCOPE_MISMATCH'] };
    }
    await this.ingestObservation(freshObservation);
    return this.evaluateOffer(key, {
      context: 'handoff',
      nowMs: options.nowMs ?? Date.now(),
    });
  }

  async compareOffers(
    keys: OfferScopeKey[],
    options: {
      context?: 'browse' | 'handoff';
      nowMs?: number;
    } = {},
  ): Promise<OfferComparisonDecision> {
    const context = options.context ?? 'browse';
    const nowMs = options.nowMs ?? Date.now();
    const evaluated = await Promise.all(
      keys.map((key) => this.evaluateOffer(key, { context, nowMs })),
    );
    const eligibleOffers = evaluated
      .filter(
        (quote) =>
          quote.eligibleForComparison && quote.deliveredTotalFen !== null,
      )
      .sort(
        (left, right) =>
          (left.deliveredTotalFen as number) -
          (right.deliveredTotalFen as number),
      );
    const datedReferenceOffers = evaluated.filter(
      (quote) => !quote.eligibleForComparison,
    );

    return {
      evaluatedAt: new Date(nowMs).toISOString(),
      context,
      lowestEligibleOffer: eligibleOffers[0] ?? null,
      eligibleOffers,
      datedReferenceOffers,
    };
  }

  private hasPriceConflict(rows: OfferObservation[]): boolean {
    if (rows.length <= 1) return false;
    const first = rows[0];
    return rows.some(
      (row) =>
        row.productPriceFen !== first.productPriceFen ||
        row.shippingFen !== first.shippingFen ||
        row.mandatoryFeesFen !== first.mandatoryFeesFen ||
        row.discountFen !== first.discountFen ||
        row.variantMatched !== first.variantMatched ||
        row.conditionMatched !== first.conditionMatched ||
        row.isPromo !== first.isPromo ||
        row.promoEndsAt?.getTime() !== first.promoEndsAt?.getTime() ||
        row.sellerDeadlineAt?.getTime() !== first.sellerDeadlineAt?.getTime(),
    );
  }

  private hasStockConflict(rows: OfferObservation[]): boolean {
    if (rows.length <= 1) return false;
    const first = rows[0];
    return rows.some((row) => row.stockStatus !== first.stockStatus ||
      row.sellerDeadlineAt?.getTime() !== first.sellerDeadlineAt?.getTime());
  }

  private toDate(value: Date | string): Date {
    return value instanceof Date ? value : new Date(value);
  }

  private assertIntegerFen(value: number, field: string) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error(`INVALID_INTEGER_FEN:${field}`);
    }
  }
}
