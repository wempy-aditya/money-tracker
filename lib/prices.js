/**
 * Market prices for portfolio holdings.
 *
 * One external source: the Yahoo Finance chart endpoint. It is free, needs no key
 * and covers everything this app needs — IDX equities (`INET.JK`), IHSG (`^JKSE`),
 * crypto (`BTC-USD`), gold (`GC=F`) and FX (`IDR=X`) — all through one shape.
 *
 * Why one source and not "whichever is cheapest": the same bitcoin quoted on
 * three venues differs by real money (Yahoo 59.135, Binance 59.413, CoinGecko
 * 59.332 in one afternoon). Mixing them makes a single holding's value jump
 * between page loads for no economic reason. One asset, one source.
 *
 * Three rules this file exists to enforce:
 *
 *   1. A price is never stored as the holding's value. The only thing persisted
 *      is a short-lived cache and the last known price, used when the network is
 *      unavailable.
 *   2. A failed fetch must not blank a number. The stale price is served and the
 *      response says it is stale, so the UI can be honest instead of showing 0.
 *   3. Everything is converted to IDR before it leaves this module. A portfolio
 *      summed in mixed currencies is a portfolio nobody can act on.
 */

'use strict';

/** Five minutes: long enough to protect the endpoint, short enough to feel live. */
const TTL_MS = 5 * 60 * 1000;

/** How long a stale quote is still shown, with a clear "stale" marker. */
const MAX_STALE_MS = 24 * 60 * 60 * 1000;

/** In-memory quote cache, keyed by symbol. Survives within one server process. */
const cache = new Map();

/** Last successfully fetched quote per symbol, no matter how old. */
const lastKnown = new Map();

class PriceError extends Error {
	constructor(message, status = 502) {
		super(message);
		this.status = status;
	}
}

/**
 * Normalises what the user types into a symbol Yahoo understands.
 *
 * IDX tickers are the ones people get wrong: `INET` has to become `INET.JK`, and
 * `BBRI` typed as `BBRI.JK` must stay that way. Anything already carrying an
 * exchange suffix or a `^` / `=` / `-` marker is passed through untouched.
 */
function normaliseSymbol(symbol) {
	const raw = String(symbol || '').trim().toUpperCase();
	if (raw === '') return '';

	// Already qualified: INET.JK, ^JKSE, GC=F, BTC-USD, IDR=X
	if (/[.^=-]/.test(raw)) return raw;

	// A bare four-letter Indonesian ticker is an IDX equity.
	if (/^[A-Z]{4}$/.test(raw)) return `${raw}.JK`;

	return raw;
}

/** True when the symbol looks like an IDX-listed equity. */
function isIdxEquity(symbol) {
	return /^[A-Z]{4}\.JK$/.test(symbol);
}

/**
 * Fetches one quote from Yahoo.
 *
 * `regularMarketPrice` is the only field trusted for value; the rest is context
 * the UI may show but never arithmetic on.
 */
async function fetchQuote(symbol, { timeoutMs = 8000 } = {}) {
	const url =
		`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
		'?interval=1d&range=1d';

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	let response;
	try {
		response = await fetch(url, {
			// Yahoo answers 403 to requests without a browser-ish UA.
			headers: { 'User-Agent': 'Mozilla/5.0 (money-tracker portfolio)' },
			signal: controller.signal,
		});
	} catch (error) {
		throw new PriceError(
			error.name === 'AbortError'
				? 'Permintaan harga melebihi batas waktu'
				: 'Tidak bisa menghubungi sumber harga'
		);
	} finally {
		clearTimeout(timer);
	}

	if (!response.ok) {
		throw new PriceError(`Sumber harga membalas ${response.status}`);
	}

	let payload;
	try {
		payload = await response.json();
	} catch (error) {
		throw new PriceError('Sumber harga mengirim data yang tidak bisa dibaca');
	}

	const result = payload && payload.chart && payload.chart.result;
	const meta = Array.isArray(result) && result[0] ? result[0].meta : null;
	const price = meta ? Number(meta.regularMarketPrice) : NaN;

	if (!meta || !Number.isFinite(price)) {
		throw new PriceError(`Simbol ${symbol} tidak dikenal atau tidak punya harga`);
	}

	return {
		symbol,
		price,
		currency: meta.currency || 'USD',
		name: meta.longName || meta.shortName || symbol,
		changePercent: Number.isFinite(Number(meta.regularMarketChangePercent))
			? Number(meta.regularMarketChangePercent)
			: null,
		marketTime: meta.regularMarketTime
			? new Date(meta.regularMarketTime * 1000).toISOString()
			: null,
		fetchedAt: Date.now(),
	};
}

/**
 * The network call, in one place so it can be replaced in tests.
 *
 * Tests that assert portfolio arithmetic must not depend on a market being open,
 * on a symbol still being listed, or on the machine having internet. Swapping this
 * one function keeps the tests deterministic without weakening the real path.
 */
let fetchQuoteImpl = fetchQuote;

/** Test seam: replace the quote fetch. Pass null to restore the real one. */
function __setFetchForTest(impl) {
	fetchQuoteImpl = impl || fetchQuote;
}

/**
 * Returns a quote for one symbol, cached.
 *
 * On failure the last known price is returned with `stale: true` rather than
 * throwing: a portfolio that blanks out whenever the internet hiccups is worse
 * than one showing yesterday's close, clearly labelled.
 */
async function quote(symbol) {
	const key = normaliseSymbol(symbol);
	if (!key) throw new PriceError('Simbol wajib diisi', 400);

	const cached = cache.get(key);
	if (cached && Date.now() - cached.fetchedAt < TTL_MS) {
		return { ...cached, stale: false, ageSeconds: Math.round((Date.now() - cached.fetchedAt) / 1000) };
	}

	try {
		const fresh = await fetchQuoteImpl(key);
		cache.set(key, fresh);
		lastKnown.set(key, fresh);
		return { ...fresh, stale: false, ageSeconds: 0 };
	} catch (error) {
		const fallback = lastKnown.get(key) || cached;
		if (fallback && Date.now() - fallback.fetchedAt < MAX_STALE_MS) {
			return {
				...fallback,
				stale: true,
				ageSeconds: Math.round((Date.now() - fallback.fetchedAt) / 1000),
				error: error.message,
			};
		}
		throw error;
	}
}

/**
 * USD -> IDR.
 *
 * Crypto and commodities are quoted in USD; the app reports everything in rupiah.
 * The rate itself is cached for the same TTL, so a page with twenty holdings
 * makes at most two upstream calls.
 */
async function usdToIdr() {
	const cached = cache.get('__FX_USDIDR');
	if (cached && Date.now() - cached.fetchedAt < TTL_MS) return cached.rate;

	try {
		// Goes through the same seam as any other quote, so a test that replaces the
		// fetch also controls the FX rate. Calling fetchQuote directly here meant the
		// rate escaped the stub and every crypto conversion test depended on the
		// real network.
		const fx = await fetchQuoteImpl('IDR=X');
		const rate = fx.price;
		if (!Number.isFinite(rate) || rate <= 0) throw new PriceError('Kurs tidak masuk akal');
		cache.set('__FX_USDIDR', { rate, fetchedAt: Date.now() });
		lastKnown.set('__FX_USDIDR', { rate, fetchedAt: Date.now() });
		return rate;
	} catch (error) {
		const fallback = lastKnown.get('__FX_USDIDR');
		// A hardcoded guess would silently misprice every USD holding, so this
		// fails loudly instead. The caller decides whether to show the portfolio
		// without converting, never to invent a rate.
		if (fallback) return fallback.rate;
		throw new PriceError(`Kurs USD/IDR tidak tersedia: ${error.message}`);
	}
}

/** Converts a quote's price to IDR, fetching the rate only when needed. */
async function quoteInIdr(symbol) {
	const q = await quote(symbol);
	if (q.currency === 'IDR') return { ...q, priceIdr: q.price, fxRate: 1 };

	const rate = await usdToIdr();
	return { ...q, priceIdr: q.price * rate, fxRate: rate };
}

/**
 * Quotes many symbols at once.
 *
 * Deliberately sequential: a burst of parallel requests is what gets an
 * unofficial endpoint rate-limited. A portfolio is a handful of symbols and the
 * cache absorbs the repeat hits.
 *
 * Returns a map keyed by the normalised symbol. A symbol that could not be priced
 * appears with `error` set instead of being dropped, so the UI can mark exactly
 * which row is unavailable.
 */
async function quotes(symbols) {
	const unique = [...new Set((symbols || []).map(normaliseSymbol).filter(Boolean))];
	const out = {};

	for (const symbol of unique) {
		try {
			out[symbol] = await quoteInIdr(symbol);
		} catch (error) {
			out[symbol] = { symbol, error: error.message, priceIdr: null };
		}
	}

	return out;
}

/** Clears the cache. Used by tests so they never depend on network state. */
function clearCache() {
	cache.clear();
	lastKnown.clear();
}

/** Exposes the cache so a test can age an entry past the TTL. */
function __cacheForTest() {
	return cache;
}

module.exports = {
	normaliseSymbol,
	isIdxEquity,
	quote,
	quotes,
	quoteInIdr,
	usdToIdr,
	clearCache,
	__cacheForTest,
	__setFetchForTest,
	PriceError,
	TTL_MS,
	MAX_STALE_MS,
};
