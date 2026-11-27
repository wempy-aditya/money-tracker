/**
 * The portfolio API.
 *
 * Prices are stubbed for the whole file: these tests are about the arithmetic and
 * the rules, not about whether Yahoo is reachable. What they pin down is the
 * promise the feature makes — the value floats, the cost does not, and the sum
 * never includes a position that could not be priced.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'money-tracker-portfolio-'));
process.env.SQLITE_FILE = path.join(tmpDir, 'portfolio.db');

const request = require('supertest');
const app = require('../server');
const prices = require('../lib/prices');

/**
 * Replaces the network for this file.
 *
 * `quote` resolves to whatever the test declares, so a holding can be valued at a
 * price the test chose. Anything unlisted answers 404 the way Yahoo does for an
 * unknown ticker.
 */
const PRICES = new Map();
// The FX rate the stub answers with unless a test overrides it.
PRICES.set('IDR=X', 16_000);

prices.__setFetchForTest(async (symbol) => {
	const price = PRICES.get(symbol);
	if (price === undefined) {
		const error = new Error(`Simbol ${symbol} tidak dikenal atau tidak punya harga`);
		error.status = 502;
		throw error;
	}
	return {
		symbol,
		price,
		currency: symbol.endsWith('.JK') || symbol === 'IDR=X' ? 'IDR' : 'USD',
		name: symbol === 'INET.JK' ? 'PT Sinergi Inti Andalan Prima Tbk' : symbol,
		changePercent: 2,
		marketTime: '2026-11-27T10:00:00.000Z',
		fetchedAt: Date.now(),
	};
});

let counter = 0;

async function signedIn(prefix = 'port') {
	counter += 1;
	const username = `${prefix}${counter}${Date.now() % 100000}`;
	const agent = request.agent(app);
	const res = await agent.post('/api/auth/register').send({ username, password: 'supersecret123' });
	assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.body)}`);
	return { agent, userId: res.body.user.userId, username };
}

/* -------------------------------------------------------------- creation */

test('INET can be recorded and is valued at the live price', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);

	const { agent } = await signedIn();

	// 10.000 shares at an average of 200: cost 2.000.000, now worth 1.780.000.
	const res = await agent.post('/api/portfolio').send({
		symbol: 'INET',
		kind: 'stock',
		quantity: 10_000,
		averagePrice: 200,
	});

	assert.equal(res.status, 201, JSON.stringify(res.body));
	const holding = res.body.holding;

	assert.equal(holding.symbol, 'INET.JK', 'a bare IDX ticker gets its suffix');
	assert.equal(holding.displaySymbol, 'INET', 'what the user typed is kept for display');
	assert.equal(holding.kind, 'stock');
	assert.equal(holding.quantity, 10_000);
	assert.equal(holding.averagePrice, 200);
	assert.equal(holding.cost, 2_000_000);
	assert.equal(holding.price, 178, 'price comes from the market');
	assert.equal(holding.marketValue, 1_780_000, 'value is qty x live price');
	assert.equal(holding.unrealized, -220_000);
	assert.equal(holding.priced, true);
	assert.equal(res.body.verified, true);
});

test('the value floats when the price changes, but the cost does not', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);

	const { agent } = await signedIn();
	const created = await agent.post('/api/portfolio').send({
		symbol: 'INET', kind: 'stock', quantity: 1_000, averagePrice: 200,
	});
	const id = created.body.holding.id;

	const before = await agent.get('/api/portfolio');
	assert.equal(before.body.holdings[0].marketValue, 178_000);
	assert.equal(before.body.summary.marketValue, 178_000);

	// The market moves. Nothing is written to the store.
	prices.clearCache();
	PRICES.set('INET.JK', 250);

	const after = await agent.get('/api/portfolio');
	assert.equal(after.body.holdings[0].price, 250);
	assert.equal(after.body.holdings[0].marketValue, 250_000, 'the value follows the price');
	assert.equal(after.body.holdings[0].cost, 200_000, 'the cost is what was actually paid');
	assert.equal(after.body.holdings[0].unrealized, 50_000);
	assert.equal(after.body.holdings[0].unrealizedPercent, 25);

	// Editing the price to the same value changes nothing about the quantity.
	const edit = await agent.put(`/api/portfolio/${id}`).send({ quantity: 2_000 });
	assert.equal(edit.body.holding.cost, 400_000);
	assert.equal(edit.body.holding.marketValue, 500_000);
});

test('a duplicate symbol is refused rather than silently double counted', async () => {
	prices.clearCache();
	PRICES.set('BBCA.JK', 6000);

	const { agent } = await signedIn();
	await agent.post('/api/portfolio').send({ symbol: 'BBCA', kind: 'stock', quantity: 100, averagePrice: 5500 });

	const again = await agent.post('/api/portfolio').send({
		symbol: 'BBCA.JK', kind: 'stock', quantity: 50, averagePrice: 6000,
	});
	assert.equal(again.status, 409);
	assert.match(again.body.error, /Sudah ada catatan/);
});

test('an unknown symbol is rejected at creation, not stored as an unpriced row', async () => {
	prices.clearCache();
	const { agent } = await signedIn();

	const res = await agent.post('/api/portfolio').send({
		symbol: 'ZZZZ', kind: 'stock', quantity: 1, averagePrice: 1,
	});
	assert.equal(res.status, 400);
	assert.match(res.body.error, /tidak bisa diverifikasi/);

	const list = await agent.get('/api/portfolio');
	assert.equal(list.body.holdings.length, 0);
});

test('holdings are validated', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);
	const { agent } = await signedIn();

	const base = { symbol: 'INET', kind: 'stock', quantity: 10, averagePrice: 100 };

	assert.equal((await agent.post('/api/portfolio').send({ ...base, symbol: '' })).status, 400);
	assert.equal((await agent.post('/api/portfolio').send({ ...base, kind: 'saham' })).status, 400);
	assert.equal((await agent.post('/api/portfolio').send({ ...base, quantity: 0 })).status, 400);
	assert.equal((await agent.post('/api/portfolio').send({ ...base, quantity: -5 })).status, 400);
	assert.equal((await agent.post('/api/portfolio').send({ ...base, quantity: 'abc' })).status, 400);
	assert.equal((await agent.post('/api/portfolio').send({ ...base, averagePrice: -1 })).status, 400);
	assert.equal((await agent.post('/api/portfolio').send({ ...base, averagePrice: 'gratis' })).status, 400);
});

/* --------------------------------------------------------------- pricing */

test('a position that cannot be priced is excluded from the total, not zeroed', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);

	const { agent } = await signedIn();
	await agent.post('/api/portfolio').send({ symbol: 'INET', kind: 'stock', quantity: 1_000, averagePrice: 200 });

	// The instrument exists but the market data does not answer for it.
	PRICES.set('BBCA.JK', 6000);
	const second = await agent.post('/api/portfolio').send({
		symbol: 'BBCA', kind: 'stock', quantity: 10, averagePrice: 6000,
	});
	assert.equal(second.status, 201);

	// Now BBCA stops being quotable.
	PRICES.delete('BBCA.JK');
	prices.clearCache();

	const res = await agent.get('/api/portfolio');
	const inet = res.body.holdings.find((h) => h.symbol === 'INET.JK');
	const bbca = res.body.holdings.find((h) => h.symbol === 'BBCA.JK');

	assert.equal(inet.priced, true);
	assert.equal(bbca.priced, false);
	assert.equal(bbca.marketValue, null, 'an unpriced row is null, never 0');
	assert.match(bbca.priceError, /tidak dikenal/);

	// The total covers only the priced row, and says so.
	assert.equal(res.body.summary.marketValue, 178_000);
	assert.equal(res.body.summary.positions, 2);
	assert.equal(res.body.summary.pricedCount, 1);
	assert.equal(res.body.summary.unpricedCount, 1);

	// Unpriced rows sort last so they cannot quietly sit at the top.
	assert.equal(res.body.holdings[res.body.holdings.length - 1].symbol, 'BBCA.JK');
});

test('crypto is converted to rupiah through the FX rate', async () => {
	prices.clearCache();
	PRICES.set('BTC-USD', 60_000);

	const { agent } = await signedIn();
	const res = await agent.post('/api/portfolio').send({
		symbol: 'BTC-USD', kind: 'crypto', quantity: 0.5, averagePrice: 50_000,
	});

	assert.equal(res.status, 201, JSON.stringify(res.body));
	// 0.5 BTC at 60.000 USD, with USD/IDR at 16.000 in the stub table.
	assert.equal(res.body.holding.price, 60_000 * 16_000);
	assert.equal(res.body.holding.marketValue, 0.5 * 60_000 * 16_000);
});

test('allocation adds up to one hundred percent of the priced value', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 100);
	PRICES.set('BBCA.JK', 9000);

	const { agent } = await signedIn();
	await agent.post('/api/portfolio').send({ symbol: 'INET', kind: 'stock', quantity: 100, averagePrice: 100 });
	await agent.post('/api/portfolio').send({ symbol: 'BBCA', kind: 'stock', quantity: 100, averagePrice: 9000 });

	const res = await agent.get('/api/portfolio');
	const total = res.body.summary.marketValue;
	const allocation = res.body.summary.allocation;

	assert.equal(total, 100 * 100 + 100 * 9000);
	const sum = allocation.reduce((acc, entry) => acc + entry.percent, 0);
	assert.ok(Math.abs(sum - 100) < 0.0001, `allocation summed to ${sum}`);
});

/* ---------------------------------------------------------------- access */

test('a holding cannot be seen or changed by another user', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);

	const a = await signedIn('portA');
	const b = await signedIn('portB');

	const created = await a.agent.post('/api/portfolio').send({
		symbol: 'INET', kind: 'stock', quantity: 100, averagePrice: 200,
	});
	const id = created.body.holding.id;

	assert.equal((await b.agent.get('/api/portfolio')).body.holdings.length, 0);
	assert.equal((await b.agent.put(`/api/portfolio/${id}`).send({ quantity: 1 })).status, 404);
	assert.equal((await b.agent.delete(`/api/portfolio/${id}`)).status, 404);

	// And the owner still owns exactly what they created.
	const mine = await a.agent.get('/api/portfolio');
	assert.equal(mine.body.holdings.length, 1);
	assert.equal(mine.body.holdings[0].quantity, 100);
});

test('deleting a holding leaves the transactions that bought it alone', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);

	const { agent, userId } = await signedIn();
	const wallet = await agent.post('/api/wallets').send({ name: 'BCA', balance: 10_000_000 });
	const walletId = wallet.body.id;

	await agent.post('/api/transactions').send({
		date: '2026-11-20', amount: 2_000_000, type: 'expense',
		category: 'Investasi', subcategory: 'INET', walletId,
		description: 'Beli INET',
	});

	const created = await agent.post('/api/portfolio').send({
		symbol: 'INET', kind: 'stock', quantity: 10_000, averagePrice: 200,
	});
	assert.equal((await agent.delete(`/api/portfolio/${created.body.holding.id}`)).status, 200);

	// The purchase really happened; the portfolio is just a view of it.
	const trx = await agent.get(`/api/transactions/${userId}/2026-11`);
	assert.equal(trx.body.length, 1);
});

test('a symbol can be peeked at without saving it', async () => {
	prices.clearCache();
	PRICES.set('INET.JK', 178);
	const { agent } = await signedIn();

	const res = await agent.get('/api/portfolio/quote/INET');
	assert.equal(res.status, 200);
	assert.equal(res.body.symbol, 'INET.JK');
	assert.equal(res.body.price, 178);
	assert.equal(res.body.name, 'PT Sinergi Inti Andalan Prima Tbk');

	assert.equal((await agent.get('/api/portfolio/quote/ZZZZ')).status, 404);
});
