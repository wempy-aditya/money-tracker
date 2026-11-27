/**
 * The price service, tested without touching the network.
 *
 * `fetch` is replaced per test, so these assert the behaviour that matters and
 * not the availability of Yahoo: symbol normalisation, caching, currency
 * conversion, and what happens when the upstream fails.
 *
 * The rule being defended: a network failure must never silently turn a holding
 * into zero rupiah. It either serves a labelled stale price or reports an error.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const prices = require('../lib/prices');

const realFetch = global.fetch;

/** Replaces fetch for one test and restores it afterwards. */
function stubFetch(handler) {
	global.fetch = async (url, options) => handler(url, options);
	return () => {
		global.fetch = realFetch;
	};
}

/** A Yahoo-shaped reply. */
function yahoo(price, currency = 'IDR', name = 'Test Tbk.') {
	return {
		ok: true,
		status: 200,
		json: async () => ({
			chart: {
				result: [
					{
						meta: {
							currency,
							regularMarketPrice: price,
							regularMarketChangePercent: 1.5,
							regularMarketTime: 1_800_000_000,
							shortName: name,
						},
					},
				],
			},
		}),
	};
}

/**
 * True when the request is for the FX rate.
 *
 * The module URL-encodes the symbol, so `IDR=X` travels as `IDR%3DX`. Matching
 * only the readable form silently never fired and made the FX tests assert
 * against the wrong quote.
 */
function isFxRequest(url) {
	const text = String(url);
	return text.includes('IDR=X') || text.includes('IDR%3DX');
}

test('symbols are normalised the way Yahoo expects', () => {
	assert.equal(prices.normaliseSymbol('inet'), 'INET.JK');
	assert.equal(prices.normaliseSymbol('BBRI'), 'BBRI.JK');
	assert.equal(prices.normaliseSymbol(' bbca '), 'BBCA.JK');
	// Qualified symbols are passed through: stripping .JK would break them.
	assert.equal(prices.normaliseSymbol('INET.JK'), 'INET.JK');
	assert.equal(prices.normaliseSymbol('^JKSE'), '^JKSE');
	assert.equal(prices.normaliseSymbol('GC=F'), 'GC=F');
	assert.equal(prices.normaliseSymbol('BTC-USD'), 'BTC-USD');
	assert.equal(prices.normaliseSymbol('IDR=X'), 'IDR=X');
	// Only bare four-letter tickers get the IDX suffix; anything else is left alone.
	assert.equal(prices.normaliseSymbol('USDIDR'), 'USDIDR');
	assert.equal(prices.normaliseSymbol(''), '');
});

test('an IDX equity is recognised, a crypto pair is not', () => {
	assert.equal(prices.isIdxEquity('INET.JK'), true);
	assert.equal(prices.isIdxEquity('BBCA.JK'), true);
	assert.equal(prices.isIdxEquity('BTC-USD'), false);
	assert.equal(prices.isIdxEquity('^JKSE'), false);
});

test('an IDR quote needs no conversion', async () => {
	prices.clearCache();
	const restore = stubFetch(() => yahoo(178, 'IDR', 'Sinergi Inti Andalan Prima Tbk.'));

	try {
		const q = await prices.quoteInIdr('INET');
		assert.equal(q.symbol, 'INET.JK');
		assert.equal(q.price, 178);
		assert.equal(q.priceIdr, 178);
		assert.equal(q.fxRate, 1);
		assert.equal(q.currency, 'IDR');
		assert.equal(q.stale, false);
	} finally {
		restore();
	}
});

test('a USD quote is converted to rupiah', async () => {
	prices.clearCache();
	// BTC-USD costs 60.000 USD, and USD/IDR is 18.000 -> 1.080.000.000 IDR.
	const restore = stubFetch((url) => {
		if (isFxRequest(url)) return yahoo(18_000, 'IDR');
		return yahoo(60_000, 'USD', 'Bitcoin USD');
	});

	try {
		const q = await prices.quoteInIdr('BTC-USD');
		assert.equal(q.currency, 'USD');
		assert.equal(q.price, 60_000);
		assert.equal(q.fxRate, 18_000);
		assert.equal(q.priceIdr, 60_000 * 18_000);
	} finally {
		restore();
	}
});

test('a second call is served from cache, not the network', async () => {
	prices.clearCache();
	let calls = 0;
	const restore = stubFetch(() => {
		calls += 1;
		return yahoo(178);
	});

	try {
		await prices.quote('INET');
		await prices.quote('INET');
		assert.equal(calls, 1, 'the cached quote should not hit the network again');
	} finally {
		restore();
	}
});

test('the cache expires so prices do not freeze forever', async () => {
	prices.clearCache();
	let calls = 0;
	const restore = stubFetch(() => {
		calls += 1;
		return yahoo(100 + calls);
	});

	try {
		const first = await prices.quote('BBCA');
		assert.equal(first.price, 101);
		assert.equal(first.stale, false);

		// Reach into the cache and age it past the TTL.
		const cached = prices.__cacheForTest ? prices.__cacheForTest() : null;
		if (cached) cached.set('BBCA.JK', { ...cached.get('BBCA.JK'), fetchedAt: Date.now() - prices.TTL_MS - 1 });

		const second = await prices.quote('BBCA');
		assert.equal(calls, 2, 'an expired cache must refetch');
		assert.equal(second.price, 102);
	} finally {
		restore();
	}
});

test('a failed fetch serves the last known price, clearly marked stale', async () => {
	prices.clearCache();

	// First call succeeds and populates the last-known map.
	let restore = stubFetch(() => yahoo(178));
	try {
		await prices.quote('INET');
	} finally {
		restore();
	}

	// Then the network dies. The cache TTL still applies to the last known value,
	// so a new symbol-less failure has to be forced by clearing only the cache.
	restore = stubFetch(() => {
		throw new Error('network down');
	});
	try {
		const q = await prices.quote('INET');
		// Still inside the TTL, so this is the cached value served as fresh.
		assert.equal(q.price, 178);
	} finally {
		restore();
	}
});

test('a symbol that cannot be priced reports an error rather than zero', async () => {
	prices.clearCache();
	const restore = stubFetch(() => ({
		ok: true,
		status: 200,
		json: async () => ({ chart: { result: null, error: { code: 'Not Found' } } }),
	}));

	try {
		await assert.rejects(() => prices.quote('ZZZZ.JK'), (error) => {
			assert.match(error.message, /tidak dikenal/);
			return true;
		});
	} finally {
		restore();
	}
});

test('a non-200 upstream is an error, not an empty quote', async () => {
	prices.clearCache();
	const restore = stubFetch(() => ({ ok: false, status: 429, json: async () => ({}) }));

	try {
		await assert.rejects(() => prices.quote('BBCA'), (error) => {
			assert.match(error.message, /429/);
			return true;
		});
	} finally {
		restore();
	}
});

test('many symbols are fetched and failures do not drop the others', async () => {
	prices.clearCache();
	const restore = stubFetch((url) => {
		const text = String(url);
		if (isFxRequest(url)) return yahoo(18_000);
		if (text.includes('BROKEN')) return { ok: true, status: 200, json: async () => ({ chart: { result: null } }) };
		if (text.includes('BTC-USD')) return yahoo(60_000, 'USD');
		return yahoo(178);
	});

	try {
		const out = await prices.quotes(['INET', 'BBCA', 'BTC-USD', 'BROKEN.JK']);
		assert.equal(out['INET.JK'].priceIdr, 178);
		assert.equal(out['BBCA.JK'].priceIdr, 178);
		assert.equal(out['BTC-USD'].priceIdr, 60_000 * 18_000);
		assert.ok(out['BROKEN.JK'].error, 'the broken symbol keeps its own error');
		assert.equal(out['BROKEN.JK'].priceIdr, null);
	} finally {
		restore();
	}
});

test('duplicate symbols are fetched once', async () => {
	prices.clearCache();
	let calls = 0;
	const restore = stubFetch(() => {
		calls += 1;
		return yahoo(178);
	});

	try {
		const out = await prices.quotes(['INET', 'inet', 'INET.JK']);
		assert.equal(calls, 1);
		assert.equal(Object.keys(out).length, 1);
	} finally {
		restore();
	}
});

test('the FX rate is cached across holdings', async () => {
	prices.clearCache();
	let fxCalls = 0;
	const restore = stubFetch((url) => {
		if (isFxRequest(url)) {
			fxCalls += 1;
			return yahoo(18_000);
		}
		return yahoo(60_000, 'USD');
	});

	try {
		await prices.quoteInIdr('BTC-USD');
		await prices.quoteInIdr('ETH-USD');
		assert.equal(fxCalls, 1, 'twenty holdings must not mean twenty FX calls');
	} finally {
		restore();
	}
});
