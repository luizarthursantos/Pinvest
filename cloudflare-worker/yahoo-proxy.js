// Pinvest Yahoo price proxy for Cloudflare Workers (free plan is enough).
//
// The app calls:  https://<your-worker>.workers.dev/?symbols=GOLD11.SA,PETR4.SA,^BVSP
// and gets back:  { "GOLD11.SA": { "price": 20.9, "previousClose": 21.1 },
//                   "XXXX9.SA":  { "error": "No data found, symbol may be delisted" } }
//
// It only talks to Yahoo's chart endpoint, so it can't be abused as an open proxy.

const MAX_SYMBOLS = 40;

export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const symbols = (url.searchParams.get('symbols') || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /^[A-Z0-9.^=\-]{1,20}$/.test(s))
      .slice(0, MAX_SYMBOLS);

    if (symbols.length === 0) {
      return Response.json({ error: 'Pass ?symbols=TICKER1,TICKER2' }, { status: 400, headers: cors });
    }

    const entries = await Promise.all(
      symbols.map(async (symbol) => {
        try {
          const resp = await fetch(
            `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`,
            {
              headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PinvestProxy/1.0)' },
              cf: { cacheTtl: 60, cacheEverything: true },
            }
          );
          const data = await resp.json().catch(() => null);
          const meta = data?.chart?.result?.[0]?.meta;
          if (meta && typeof meta.regularMarketPrice === 'number') {
            return [symbol, {
              price: meta.regularMarketPrice,
              previousClose: meta.previousClose ?? meta.chartPreviousClose ?? null,
            }];
          }
          const err = data?.chart?.error?.description || data?.chart?.error?.code || `Yahoo HTTP ${resp.status}`;
          return [symbol, { error: err }];
        } catch (e) {
          return [symbol, { error: String(e) }];
        }
      })
    );

    return Response.json(Object.fromEntries(entries), {
      headers: { ...cors, 'Cache-Control': 'max-age=60' },
    });
  },
};
