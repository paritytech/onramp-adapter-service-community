/**
 * Places one headless buy order for one funding request.
 *
 * The funding id is the order's reference and idempotency key at Meld, so a repeated call can
 * only return the first order. The order is stored before it is answered: a row still `created`
 * means the buyer never got a way to pay.
 */
import { randomUUID } from 'node:crypto';
import { normalizeAddress } from '../address.js';
import type { AuditEvent, AuditLog } from '../audit.js';
import type { Subject } from '../auth.js';
import type { Config } from '../config.js';
import { providerUnavailable, reject, upstreamUnavailable } from '../contract.js';
import type { OrderRequest, OrderResponse } from '../contract/headless.js';
import type { CustomerService } from '../customer/service.js';
import { newFundingRecord } from '../funding/record.js';
import { inFlight, keyReused, refuseIfOver, sameRequest, surfaceExpired } from '../funding/replay.js';
import { IllegalTransition } from '../funding/state.js';
import type { FundingStore } from '../funding/store.js';
import type { Surface } from '../funding/surface.js';
import type { FundingRecord } from '../funding/types.js';
import { resolveForDirection } from '../meld/catalog.js';
import type { MethodCategory } from '../meld/discovery.js';
import type { HeadlessOrder, MeldHeadlessOrders } from '../meld/headless/order.js';
import { orderRefusal, providerRejected } from '../meld/refusal.js';
import { methodUnsupported, type BuyOffer, type OrderValidator } from './validate.js';

const SURFACE_OF: Partial<Record<MethodCategory, Surface>> = { card: 'card', bank: 'bank' };

export interface OrderDeps {
  cfg: Pick<Config, 'session_creation_enabled' | 'meld'>;
  checks: Pick<OrderValidator, 'checkBuy' | 'category'>;
  customers: Pick<CustomerService, 'known'>;
  funding: Pick<FundingStore, 'reserve' | 'update'>;
  meld: Pick<MeldHeadlessOrders, 'place'>;
  audit: AuditLog;
  clock?: () => number;
  newId?: () => string;
}

/** Who asks, and from where. */
export interface OrderCaller {
  subject: Subject;
  customerKeyHash: string;
  requestId: string;
  clientIpAddress: string | undefined;
}

export class OrderService {
  private readonly clock: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: OrderDeps) {
    this.clock = deps.clock ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  async place(caller: OrderCaller, request: OrderRequest): Promise<OrderResponse> {
    const { cfg, checks, customers, funding } = this.deps;
    if (!cfg.session_creation_enabled) throw reject({ tag: 'RouteWithdrawn' }, 'Session creation is disabled by the operator.');
    if (!cfg.meld.headless.providers.includes(request.provider)) {
      throw providerUnavailable(`${request.provider} is not in meld.headless.providers.`);
    }

    const code = resolveForDirection(request.destinationCurrencyCode, 'buy').code;
    const walletAddress = normalizeAddress(request.walletAddress);
    const offer: BuyOffer = {
      provider: request.provider,
      direction: 'buy',
      code,
      paymentMethodType: request.paymentMethodType,
      country: request.country,
      currency: request.fiat.toUpperCase(),
      sourceAmount: request.sourceAmount,
    };
    await checks.checkBuy(offer);
    const surface = this.surfaceOf(await checks.category(offer), request.paymentMethodType);
    const { meldCustomerId } = await customers.known(caller.customerKeyHash);

    const candidate = newFundingRecord({
      id: this.newId(),
      subject: caller.subject,
      direction: 'buy',
      destinationCurrencyCode: code,
      walletAddress,
      sourceAmount: request.sourceAmount,
      cryptoAmount: undefined,
      fiat: offer.currency,
      country: request.country,
      paymentMethodType: request.paymentMethodType,
      serviceProvider: request.provider,
      clientReference: request.idempotencyKey,
      rail: 'meld',
      surface,
      status: 'created',
      now: this.clock(),
    });
    const reservation = await funding.reserve(candidate);
    const row = reservation.outcome === 'existing' ? reservation.record : candidate;
    if (reservation.outcome === 'existing') {
      refuseIfOver(row);
      if (!sameRequest(row, candidate)) throw keyReused(row, request.idempotencyKey);
      if (row.status === 'transaction_seen') throw surfaceExpired(row, 'which already has a payment');
      if (row.payment_instructions !== undefined) return this.storedBankOrder(row);
    }

    const order = await this.send(row, caller, { ...offer, customerId: meldCustomerId, walletAddress });
    if (row.status === 'created') {
      await this.record(row, order, caller, request.idempotencyKey);
      this.audited('order.created', row, caller);
    } else if (row.meld_order_id !== order.orderId) {
      throw surfaceExpired(row, 'whose order Meld answered with another');
    }
    return order.surface === 'card'
      ? { fundingRequestId: row.id, surface: 'card', checkout: order.checkout }
      : { fundingRequestId: row.id, surface: 'bank', instructions: order.instructions, ...(order.expiresAt === undefined ? {} : { expiresAt: order.expiresAt }) };
  }

  /** Card and bank are the surfaces this service presents. A catalog that cannot be read says nothing. */
  private surfaceOf(category: MethodCategory | undefined, method: string): Surface {
    if (category === undefined) throw upstreamUnavailable('The route catalog could not be read, so the payment surface is not known.');
    const surface = SURFACE_OF[category];
    if (surface === undefined) throw methodUnsupported(`Method ${method} (${category}) has no headless surface.`);
    return surface;
  }

  private storedBankOrder(row: FundingRecord): OrderResponse {
    const { payment_instructions: instructions, expires_at: expiresAt } = row;
    if (instructions === undefined || (expiresAt ?? Infinity) <= this.clock()) {
      throw surfaceExpired(row, `whose bank order closed at ${String(expiresAt)}`);
    }
    return { fundingRequestId: row.id, surface: 'bank', instructions, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }

  /**
   * Sends the order under the row's id. For a row still `created`, a definitive refusal ends the
   * request and frees its key; an open outcome leaves it for a repeat. A row past `created` is
   * never changed here: the buyer can already hold a way to pay.
   */
  private async send(row: FundingRecord, caller: OrderCaller, terms: BuyOffer & { customerId: string; walletAddress: string }): Promise<HeadlessOrder> {
    try {
      const order = await this.deps.meld.place({
        reference: row.id,
        customerId: terms.customerId,
        provider: terms.provider,
        paymentMethodType: terms.paymentMethodType,
        countryCode: terms.country,
        sourceAmount: terms.sourceAmount,
        sourceCurrencyCode: terms.currency,
        destinationCurrencyCode: terms.code,
        walletAddress: terms.walletAddress,
        clientIpAddress: caller.clientIpAddress,
      });
      if (order.surface !== row.surface) throw providerRejected(`Meld answered a ${row.surface} order with a ${order.surface} order.`);
      return order;
    } catch (cause) {
      const refusal = orderRefusal(cause);
      const definitive = refusal.failure.tag !== 'ProviderTimeout';
      if (!definitive) throw refusal;
      if (row.status !== 'created') throw surfaceExpired(row, `whose order Meld no longer returns: ${refusal.message}`);
      await this.deps.funding.update(row.id, 'refused', this.clock(), { releaseReference: true, reason: refusal.failure.tag });
      this.audited('order.refused', row, caller, refusal.failure.tag);
      throw refusal;
    }
  }

  /** Stores the order before the buyer gets it. A parallel call that stored first makes this one wait. */
  private async record(row: FundingRecord, order: HeadlessOrder, caller: OrderCaller, key: string): Promise<void> {
    try {
      await this.deps.funding.update(row.id, 'session_opened', this.clock(), {
        meldOrderId: order.orderId,
        ...(order.surface === 'bank' ? { paymentInstructions: order.instructions } : {}),
        ...(order.surface === 'bank' && order.expiresAt !== undefined ? { expiresAt: order.expiresAt } : {}),
      });
    } catch (cause) {
      if (cause instanceof IllegalTransition) throw inFlight(row, key);
      this.audited('order.orphaned', row, caller, 'order placed but the funding record could not be advanced');
      throw cause;
    }
  }

  private audited(event: AuditEvent['event'], row: FundingRecord, caller: OrderCaller, reason?: string): void {
    this.deps.audit.info(
      {
        event,
        alias: row.subject_alias,
        productId: row.product_id,
        requestId: caller.requestId,
        rail: row.rail,
        destinationCurrencyCode: row.destination_currency_code,
        fiat: row.fiat,
        ...(row.source_amount === undefined ? {} : { sourceAmount: row.source_amount }),
        ...(row.wallet_address === undefined ? {} : { walletAddress: row.wallet_address }),
        ...(row.country === undefined ? {} : { country: row.country }),
        ...(reason === undefined ? {} : { reason }),
      },
      `${event} for funding request ${row.id}`,
    );
  }
}
