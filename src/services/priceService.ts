import type { PriceSource } from '../types';

export interface PriceData {
  price: number;
  change?: number;
  changePercent?: number;
}

// Log of the last price refresh, shown in the app so failures can be diagnosed
// without browser dev tools.
let refreshLog: string[] = [];
function log(msg: string) {
  refreshLog.push(`${new Date().toLocaleTimeString()} ${msg}`);
}
export function getRefreshLog(): string[] {
  return [...refreshLog];
}

function describeError(err: unknown): string {
  if (err instanceof DOMException && err.name === 'AbortError') return 'timed out';
  if (err instanceof TypeError) return `network/CORS error (${err.message})`;
  return err instanceof Error ? err.message : String(err);
}

async function readBodySnippet(resp: Response): Promise<string> {
  try {
    return (await resp.text()).replace(/\s+/g, ' ').slice(0, 160);
  } catch {
    return '';
  }
}

function stripSaSuffix(ticker: string): string {
  return ticker.replace(/\.SA$/i, '');
}

function buildBrapiUrl(brapiTickers: string[], token: string): string {
  const joined = brapiTickers.join(',');
  const tokenParam = token ? `&token=${encodeURIComponent(token)}` : '';
  return `https://brapi.dev/api/quote/${joined}?fundamental=false${tokenParam}`;
}

function parseBrapiResults(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  items: any[],
  tickerMap: Record<string, string>,
  result: Record<string, PriceData>
) {
  for (const item of items) {
    if (item.symbol && typeof item.regularMarketPrice === 'number') {
      const original = tickerMap[item.symbol.toUpperCase()] ?? item.symbol.toUpperCase();
      result[original.toUpperCase()] = {
        price: item.regularMarketPrice,
        change: typeof item.regularMarketChange === 'number' ? item.regularMarketChange : undefined,
        changePercent: typeof item.regularMarketChangePercent === 'number' ? item.regularMarketChangePercent : undefined,
      };
    }
  }
}

async function fetchBrapi(tickers: string[], token: string): Promise<Record<string, PriceData>> {
  const result: Record<string, PriceData> = {};

  // BRAPI uses tickers without .SA suffix
  const tickerMap: Record<string, string> = {};
  const brapiTickers: string[] = [];
  for (const t of tickers) {
    const stripped = stripSaSuffix(t);
    tickerMap[stripped.toUpperCase()] = t;
    brapiTickers.push(stripped);
  }

  // Free tier only supports 1 ticker per request — fetch all in parallel
  const fetches = brapiTickers.map(async (ticker) => {
    try {
      const resp = await fetch(buildBrapiUrl([ticker], token));
      if (!resp.ok) {
        log(`brapi ${ticker}: HTTP ${resp.status} ${await readBodySnippet(resp)}`);
        return;
      }
      const data = await resp.json();
      const before = Object.keys(result).length;
      parseBrapiResults(data.results ?? [], tickerMap, result);
      if (Object.keys(result).length > before) {
        log(`brapi ${ticker}: OK ${data.results?.[0]?.regularMarketPrice}`);
      } else {
        log(`brapi ${ticker}: no price in response`);
      }
    } catch (e) {
      log(`brapi ${ticker}: ${describeError(e)}`);
    }
  });

  await Promise.all(fetches);
  return result;
}

// Yahoo sends no CORS headers, so the published app can't call it directly.
// Preferred: the user's own Cloudflare Worker (see cloudflare-worker/), which
// returns all prices in one request. Fallback: free public CORS proxies, which
// are slow and often down.
const PUBLIC_PROXIES: { name: string; wrap: (url: string) => string }[] = [
  { name: 'allorigins', wrap: (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}` },
  { name: 'codetabs', wrap: (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}` },
];
const PROXY_TIMEOUT_MS = 10000;
const WORKER_TIMEOUT_MS = 20000;
let preferredProxy = 0;
// Public proxies that timed out twice during the current refresh are skipped
// for the rest of it, so a dead proxy doesn't add a timeout to every ticker.
let proxyTimeouts = new Map<number, number>();

// B3 tickers (e.g. PETR4, GOLD11, BOVA11) need the .SA suffix on Yahoo; tickers
// that already have a suffix (GOLD11.SA) or are not B3 codes (AAPL, ^BVSP) are kept.
function toYahooSymbol(ticker: string): string {
  const t = ticker.trim().toUpperCase();
  return /^[A-Z]{4}\d{1,2}F?$/.test(t) ? `${t}.SA` : t;
}

async function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function toPriceData(price: number, prev: unknown): PriceData {
  const change = typeof prev === 'number' && prev > 0 ? price - prev : undefined;
  return {
    price,
    change,
    changePercent: change !== undefined ? (change / (prev as number)) * 100 : undefined,
  };
}

async function fetchViaWorker(
  workerUrl: string,
  symbols: string[]
): Promise<Record<string, PriceData>> {
  const result: Record<string, PriceData> = {};
  const url = `${workerUrl.replace(/\/+$/, '')}/?symbols=${symbols.map(encodeURIComponent).join(',')}`;
  let data;
  try {
    const resp = await fetchWithTimeout(url, WORKER_TIMEOUT_MS);
    const body = await resp.text();
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`HTTP ${resp.status}, not JSON: ${body.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${body.replace(/\s+/g, ' ').slice(0, 160)}`);
  } catch (err) {
    log(`yahoo via your proxy: ${describeError(err)}`);
    return result;
  }
  for (const sym of symbols) {
    const item = data?.[sym];
    if (item && typeof item.price === 'number') {
      result[sym] = toPriceData(item.price, item.previousClose);
      log(`yahoo ${sym} via your proxy: OK ${item.price}`);
    } else {
      log(`yahoo ${sym} via your proxy: ${item?.error ?? 'missing from response'}`);
    }
  }
  return result;
}

async function fetchViaPublicProxy(symbol: string): Promise<PriceData | undefined> {
  const target = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`;
  for (let k = 0; k < PUBLIC_PROXIES.length; k++) {
    const idx = (preferredProxy + k) % PUBLIC_PROXIES.length;
    const proxy = PUBLIC_PROXIES[idx];
    if ((proxyTimeouts.get(idx) ?? 0) >= 2) {
      log(`yahoo ${symbol} via ${proxy.name}: skipped (timing out)`);
      continue;
    }
    let data;
    try {
      const resp = await fetchWithTimeout(proxy.wrap(target), PROXY_TIMEOUT_MS);
      const body = await resp.text();
      try {
        data = JSON.parse(body);
      } catch {
        throw new Error(`HTTP ${resp.status}, not JSON: ${body.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
      if (!resp.ok && !data?.chart) {
        throw new Error(`HTTP ${resp.status}: ${body.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
    } catch (err) {
      const msg = describeError(err);
      log(`yahoo ${symbol} via ${proxy.name}: ${msg}`);
      if (msg === 'timed out') proxyTimeouts.set(idx, (proxyTimeouts.get(idx) ?? 0) + 1);
      continue;
    }
    preferredProxy = idx;
    const meta = data?.chart?.result?.[0]?.meta;
    if (!meta || typeof meta.regularMarketPrice !== 'number') {
      // Yahoo answered but has no price: unknown ticker, no point retrying.
      const yErr = data?.chart?.error?.description ?? data?.chart?.error?.code ?? 'no price';
      log(`yahoo ${symbol} via ${proxy.name}: Yahoo says "${yErr}"`);
      return undefined;
    }
    log(`yahoo ${symbol} via ${proxy.name}: OK ${meta.regularMarketPrice}`);
    return toPriceData(
      meta.regularMarketPrice,
      typeof meta.previousClose === 'number' ? meta.previousClose : meta.chartPreviousClose
    );
  }
  return undefined;
}

async function fetchYahoo(
  tickers: string[],
  workerUrl: string
): Promise<Record<string, PriceData>> {
  const result: Record<string, PriceData> = {};
  const bySymbol = new Map<string, string[]>();
  for (const t of tickers) {
    const sym = toYahooSymbol(t);
    bySymbol.set(sym, [...(bySymbol.get(sym) ?? []), t.toUpperCase()]);
  }
  const symbols = [...bySymbol.keys()];
  const put = (sym: string, pd: PriceData) => {
    for (const t of bySymbol.get(sym) ?? []) result[t] = pd;
  };

  if (workerUrl) {
    const prices = await fetchViaWorker(workerUrl, symbols);
    for (const [sym, pd] of Object.entries(prices)) put(sym, pd);
    return result;
  }

  log('No Yahoo proxy URL set in Settings: using slow public proxies');
  proxyTimeouts = new Map();
  const queue = [...symbols];
  const worker = async () => {
    for (let sym = queue.shift(); sym !== undefined; sym = queue.shift()) {
      const pd = await fetchViaPublicProxy(sym);
      if (pd) put(sym, pd);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, symbols.length) }, worker));
  return result;
}

export async function testYahooConnection(workerUrl: string, tickers: string[]): Promise<string> {
  const test = tickers.length > 0 ? tickers : ['PETR4.SA'];
  refreshLog = [];
  const prices = await fetchYahoo(test, workerUrl);
  const ok = test.filter((t) => prices[t.toUpperCase()] !== undefined).length;
  return [`OK: ${ok}/${test.length}`, ...refreshLog].join('\n');
}

export async function testBrapiConnection(token: string, tickers?: string[]): Promise<string> {
  const testTickers = tickers && tickers.length > 0 ? tickers : ['PETR4'];
  const lines: string[] = [];
  lines.push(`Testing ${testTickers.length} ticker(s)...`);

  const ok: string[] = [];
  const failed: string[] = [];

  // Fetch each ticker individually (free tier limit)
  const fetches = testTickers.map(async (t) => {
    const stripped = stripSaSuffix(t);
    const tokenParam = token ? `&token=${encodeURIComponent(token)}` : '';
    const url = `https://brapi.dev/api/quote/${stripped}?fundamental=false${tokenParam}`;
    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        failed.push(`${t}: HTTP ${resp.status}`);
        return;
      }
      const data = await resp.json();
      const item = data.results?.[0];
      if (item && typeof item.regularMarketPrice === 'number') {
        ok.push(`${item.symbol}: R$ ${item.regularMarketPrice} (${item.regularMarketChangePercent}%)`);
      } else {
        failed.push(`${t}: no price data`);
      }
    } catch (err) {
      failed.push(`${t}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  await Promise.all(fetches);

  lines.push(`OK: ${ok.length}/${testTickers.length}`);
  for (const line of ok) lines.push(`  ${line}`);
  if (failed.length > 0) {
    lines.push(`Failed: ${failed.length}`);
    for (const line of failed) lines.push(`  ${line}`);
  }

  return lines.join('\n');
}

export async function fetchPrices(
  tickers: string[],
  source: PriceSource,
  brapiToken: string = '',
  yahooProxyUrl: string = ''
): Promise<Record<string, PriceData>> {
  refreshLog = [];
  log(`Refreshing ${tickers.length} ticker(s) from ${source}`);
  if (tickers.length === 0) return {};
  const unique = [...new Set(tickers.map((t) => t.toUpperCase()))];

  switch (source) {
    case 'brapi':
      return fetchBrapi(unique, brapiToken);
    case 'yahoo':
      return fetchYahoo(unique, yahooProxyUrl);
    default:
      return fetchBrapi(unique, brapiToken);
  }
}
