import { useCallback } from 'react';
import { useStore } from '../store/useStore';
import { fetchPrices } from '../services/priceService';

type RefreshResult = { updated: number; total: number };

// Only one refresh runs at a time: a tap while the page-load refresh is still
// running waits for it instead of starting a second one that competes with it.
let inFlight: Promise<RefreshResult> | null = null;

export function usePriceRefresh() {
  const investments = useStore((s) => s.investments);
  const priceSource = useStore((s) => s.priceSource);
  const brapiToken = useStore((s) => s.brapiToken);
  const yahooProxyUrl = useStore((s) => s.yahooProxyUrl);
  const updatePrices = useStore((s) => s.updatePrices);

  const refresh = useCallback((): Promise<RefreshResult> => {
    if (inFlight) return inFlight;
    const run = async (): Promise<RefreshResult> => {
      const tickers = investments
        .filter((i) => i.type === 'stock' && i.ticker)
        .map((i) => i.ticker!);
      if (tickers.length === 0) return { updated: 0, total: 0 };
      const prices = await fetchPrices(tickers, priceSource, brapiToken, yahooProxyUrl);
      updatePrices(prices);
      const unique = new Set(tickers.map((t) => t.toUpperCase()));
      const updated = [...unique].filter((t) => prices[t] !== undefined).length;
      return { updated, total: unique.size };
    };
    inFlight = run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }, [investments, priceSource, brapiToken, yahooProxyUrl, updatePrices]);

  return refresh;
}
