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

// Yahoo's quote endpoint now requires a session "crumb" and Yahoo sends no CORS
// headers, so a browser on GitHub Pages can't call it directly. We use the chart
// endpoint (no crumb needed) through free public CORS proxies, trying each in turn.
const CORS_PROXIES: { name: string; wrap: (url: string) => string }[] = [
  { name: 'codetabs', wrap: (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}` },
  { name: 'allorigins', wrap: (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}` },
  { name: 'corsproxy.io', wrap: (url) => `https://corsproxy.io/?url=${encodeURIComponent(url)}` },
];
const PROXY_TIMEOUT_MS = 8000;
let preferredProxy = 0;
// Proxies that timed out during the current refresh are skipped for the rest of
// it, so one dead proxy doesn't add a timeout to every ticker.
let deadProxies = new Set<number>();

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

async function fetchYahooChart(symbol: string): Promise<PriceData | undefined> {
  const target = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`;
  for (let k = 0; k < CORS_PROXIES.length; k++) {
    const idx = (preferredProxy + k) % CORS_PROXIES.length;
    const proxy = CORS_PROXIES[idx];
    if (deadProxies.has(idx)) {
      log(`yahoo ${symbol} via ${proxy.name}: skipped (timed out earlier)`);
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
      if (msg === 'timed out') deadProxies.add(idx);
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
    const price: number = meta.regularMarketPrice;
    log(`yahoo ${symbol} via ${proxy.name}: OK ${price}`);
    const prev = typeof meta.previousClose === 'number' ? meta.previousClose : meta.chartPreviousClose;
    const change = typeof prev === 'number' && prev > 0 ? price - prev : undefined;
    return {
      price,
      change,
      changePercent: change !== undefined ? (change / prev) * 100 : undefined,
    };
  }
  return undefined;
}

async function fetchYahoo(tickers: string[]): Promise<Record<string, PriceData>> {
  const result: Record<string, PriceData> = {};
  deadProxies = new Set();
  const queue = [...tickers];
  // Limited concurrency to stay under the free proxies' rate limits.
  const worker = async () => {
    for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
      const pd = await fetchYahooChart(toYahooSymbol(t));
      if (pd) result[t.toUpperCase()] = pd;
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, tickers.length) }, worker));
  return result;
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
  brapiToken: string = ''
): Promise<Record<string, PriceData>> {
  refreshLog = [];
  log(`Refreshing ${tickers.length} ticker(s) from ${source}`);
  if (tickers.length === 0) return {};
  const unique = [...new Set(tickers.map((t) => t.toUpperCase()))];

  switch (source) {
    case 'brapi':
      return fetchBrapi(unique, brapiToken);
    case 'yahoo':
      return fetchYahoo(unique);
    default:
      return fetchBrapi(unique, brapiToken);
  }
}
