import { QUOTE, buyQuoteBody, readQuotes, type MeldQuote, type QuoteParams } from '../client.js';
import type { MeldSend } from '../transport.js';

const HEADLESS = 'HEADLESS';

export class MeldHeadlessQuotes {
  constructor(
    private readonly send: MeldSend,
    /** The providers whose checkout the client can present. */
    private readonly providers: readonly string[],
  ) {}

  /**
   * Offers a buyer can pay inside the product.
   *
   * The answer is filtered again here: Meld answers an older version with widget rows, and a
   * widget row has no order this service can place.
   */
  async quote(params: QuoteParams): Promise<MeldQuote[]> {
    const body = buyQuoteBody({ ...params, serviceProviders: this.providers });
    const offers = readQuotes(await this.send('POST', `${QUOTE}?integrationMode=${HEADLESS}`, body));
    return offers.filter(
      (offer) => offer.integrationMode === HEADLESS && this.providers.includes(offer.serviceProvider),
    );
  }
}
