import type { PriceSource } from '../types';

/**
 * Converts a user-entered ticker into the symbol each API expects.
 * - brapi uses bare B3 symbols (GOLD11), so a Yahoo-style ".SA" suffix is stripped.
 * - Yahoo uses the ".SA" suffix for B3 symbols, so the ticker is sent as entered.
 */
function toApiSymbol(ticker: string, source: PriceSource): string {
  const t = ticker.trim().toUpperCase();
  if (source === 'brapi') return t.replace(/\.SA$/, '');
  return t;
}

async function fetchBrapiOne(symbol: string): Promise<number | undefined> {
  try {
    const resp = await fetch(
      `https://brapi.dev/api/quote/${encodeURIComponent(symbol)}?fundamental=false`
    );
    if (!resp.ok) throw new Error(`brapi ${resp.status} for ${symbol}`);
    const data = await resp.json();
    const item = (data.results ?? [])[0];
    if (item && typeof item.regularMarketPrice === 'number') return item.regularMarketPrice;
  } catch (err) {
    console.error('brapi fetch error:', err);
  }
  return undefined;
}

// One request per symbol: an unknown ticker in a batched brapi request fails
// the whole request, and the free plan only allows one ticker per request.
async function fetchBrapi(symbols: string[]): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  const prices = await Promise.all(symbols.map(fetchBrapiOne));
  symbols.forEach((s, idx) => {
    const p = prices[idx];
    if (p !== undefined) result[s] = p;
  });
  return result;
}

async function fetchYahoo(symbols: string[]): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  try {
    const resp = await fetch(
      `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${symbols
        .map(encodeURIComponent)
        .join(',')}`
    );
    if (!resp.ok) throw new Error(`yahoo ${resp.status}`);
    const data = await resp.json();
    for (const item of data.quoteResponse?.result ?? []) {
      if (item.symbol && typeof item.regularMarketPrice === 'number') {
        result[item.symbol.toUpperCase()] = item.regularMarketPrice;
      }
    }
  } catch (err) {
    console.error('yahoo fetch error:', err);
  }
  return result;
}

/**
 * Fetches prices and returns them keyed by the tickers exactly as stored on the
 * investments, so the store can match them even when the API symbol differs
 * (e.g. GOLD11.SA stored, GOLD11 sent to brapi).
 */
export async function fetchPrices(
  tickers: string[],
  source: PriceSource
): Promise<Record<string, number>> {
  if (tickers.length === 0) return {};

  const bySymbol = new Map<string, string[]>();
  for (const t of new Set(tickers)) {
    const sym = toApiSymbol(t, source);
    bySymbol.set(sym, [...(bySymbol.get(sym) ?? []), t]);
  }
  const symbols = [...bySymbol.keys()];

  const apiPrices = source === 'yahoo' ? await fetchYahoo(symbols) : await fetchBrapi(symbols);

  const result: Record<string, number> = {};
  for (const [sym, originals] of bySymbol) {
    if (apiPrices[sym] === undefined) continue;
    for (const t of originals) result[t] = apiPrices[sym];
  }
  return result;
}
