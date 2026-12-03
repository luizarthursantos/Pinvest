# Pinvest Yahoo proxy (Cloudflare Worker)

Browsers can't call Yahoo Finance directly from the published app (no CORS headers),
and free public CORS proxies are unreliable. This tiny Worker fetches the prices for the
app. Cloudflare's free plan allows 100,000 requests per day.

## Deploy (about 5 minutes, no card needed)

1. Sign up / log in at https://dash.cloudflare.com
2. Go to **Compute (Workers)** → **Workers & Pages** → **Create** → **Create Worker**
   (choose "Start with Hello World").
3. Give it a name, e.g. `pinvest-prices`, and click **Deploy**.
4. Click **Edit code**, replace everything with the contents of
   [`yahoo-proxy.js`](./yahoo-proxy.js), and click **Deploy**.
5. Copy the Worker's address, e.g. `https://pinvest-prices.<your-name>.workers.dev`.
   Opening `https://pinvest-prices.<your-name>.workers.dev/?symbols=GOLD11.SA`
   in a browser should show a price.
6. In Pinvest: **Settings → Price Data Source → Yahoo Finance**, paste the address
   into **Yahoo proxy URL**, and press **Test Yahoo Connection**.
