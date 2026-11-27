/**
 * Regression tests for the QA findings of 2026-11-27.
 *
 * Each test names the bug it prevents from coming back. They live in their own
 * file rather than being sprinkled through the flow tests because every one of
 * them describes a wrong behaviour that used to look correct — the failure mode
 * in all cases was silence, not an error.
 *
 * See QA-REPORT-2026-11-27.md for the original reproduction steps.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Throwaway database, set before any route module is required.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'money-tracker-qa-'));
process.env.SQLITE_FILE = path.join(tmpDir, 'qa.db');

const request = require('supertest');
const app = require('../server');

let counter = 0;

async function signedIn(prefix = 'qa') {
	counter += 1;
	const username = `${prefix}${counter}${Date.now() % 100000}`;
	const agent = request.agent(app);
	const res = await agent.post('/api/auth/register').send({ username, password: 'supersecret123' });
	assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.body)}`);
	return { agent, userId: res.body.user.userId, username };
}

async function seedWallet(agent, overrides = {}) {
	const res = await agent.post('/api/wallets').send({ name: 'Dompet', balance: 1_000_000, ...overrides });
	assert.equal(res.status, 201, `wallet create failed: ${JSON.stringify(res.body)}`);
	return res.body.id;
}

/** A date far in the future, so `targetDate` checks never expire. */
const FUTURE = '2099-12-31';

/* ------------------------------------------------- C-01: orphaned ledger */

test('C-01 deleting a wallet still referenced by transactions is refused', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 5_000_000 });

	await agent.post('/api/transactions').send({
		date: '2030-01-05', amount: 100_000, type: 'expense', walletId,
		category: 'Makan', subcategory: 'Harian'
	});

	// Previously 200, which left the transaction pointing at nothing and made it
	// impossible to delete or edit that transaction ever again.
	const res = await agent.delete(`/api/wallets/${walletId}`);
	assert.equal(res.status, 409);
	assert.equal(res.body.references.transactions, 1);
	assert.match(res.body.error, /masih dipakai/i);

	// The wallet is still there and the ledger is still manageable.
	const wallets = await agent.get('/api/wallets');
	assert.ok(wallets.body.some((w) => w.id === walletId));

	const trx = await agent.get(`/api/transactions/${userId}/2030-01`);
	assert.equal(trx.body.length, 1);
	assert.equal((await agent.delete(`/api/transactions/${trx.body[0].id}`)).status, 200);
});

test('C-01 a wallet with no references can still be deleted', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1000 });

	assert.equal((await agent.delete(`/api/wallets/${walletId}`)).status, 200);
	assert.equal((await agent.get('/api/wallets')).body.length, 0);
});

test('H-03 deleting a wallet still used by a recurring rule or goal is refused', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 2_000_000, frozen: 500_000 });

	const rule = await agent.post('/api/recurring').send({
		name: 'Internet', amount: 300_000, type: 'expense', frequency: 'monthly',
		startDate: '2030-01-01', walletId
	});
	assert.equal(rule.status, 201);

	const blocked = await agent.delete(`/api/wallets/${walletId}`);
	assert.equal(blocked.status, 409);
	assert.equal(blocked.body.references.recurring, 1);

	await agent.delete(`/api/recurring/${rule.body.id}`);
	assert.equal((await agent.delete(`/api/wallets/${walletId}`)).status, 200);
});

/* ------------------------------------------------- C-02: budget truth */

test('C-02 budget usage matches the ledger when the expense came first', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 5_000_000 });

	// Record the expense BEFORE the budget exists. The old counter only moved on
	// write, so this ordering left the Anggaran page showing Rp0 forever while
	// the Dashboard showed the real spend.
	await agent.post('/api/transactions').send({
		date: '2028-03-10', amount: 150_000, type: 'expense', walletId,
		category: 'Makan', subcategory: 'Harian'
	});

	await agent.post('/api/budgeting').send({
		month: '2028-03',
		categories: [{ name: 'Makan', total: 1_000_000, subcategories: [{ name: 'Harian', amount: 1_000_000 }] }]
	});

	const budget = await agent.get(`/api/budgeting/${userId}/2028-03`);
	assert.equal(budget.body.categories[0].subcategories[0].used, 150_000);

	const compare = await agent.get(`/api/analytics/budget-vs-actual/${userId}/2028-03`);
	const row = compare.body.find((r) => r.subcategory === 'Harian');
	assert.equal(row.actual, 150_000);

	// The two pages must agree — that is the whole point.
	assert.equal(budget.body.categories[0].subcategories[0].used, row.actual);
});

test('C-02 usage follows the month the transaction is moved to', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 5_000_000 });

	await agent.post('/api/budgeting').send({
		month: '2028-04',
		categories: [{ name: 'Makan', total: 900_000, subcategories: [{ name: 'Harian', amount: 900_000 }] }]
	});
	await agent.post('/api/budgeting').send({
		month: '2028-05',
		categories: [{ name: 'Makan', total: 900_000, subcategories: [{ name: 'Harian', amount: 900_000 }] }]
	});

	const created = await agent.post('/api/transactions').send({
		date: '2028-04-15', amount: 400_000, type: 'expense', walletId,
		category: 'Makan', subcategory: 'Harian'
	});

	assert.equal((await agent.get(`/api/budgeting/${userId}/2028-04`)).body.categories[0].subcategories[0].used, 400_000);

	await agent.put(`/api/transactions/${created.body.id}`).send({
		date: '2028-05-15', amount: 400_000, type: 'expense', walletId,
		category: 'Makan', subcategory: 'Harian'
	});

	assert.equal((await agent.get(`/api/budgeting/${userId}/2028-04`)).body.categories[0].subcategories[0].used, 0);
	assert.equal((await agent.get(`/api/budgeting/${userId}/2028-05`)).body.categories[0].subcategories[0].used, 400_000);
});

/* ------------------------------------------------- H-01: numeric wallet */

test('H-01 a non-numeric wallet balance is rejected', async () => {
	const { agent } = await signedIn();

	// Used to answer 201 and store the string, which turned into null after the
	// first subtraction and poisoned every total that read it.
	assert.equal((await agent.post('/api/wallets').send({ name: 'Rusak', balance: 'abc' })).status, 400);
	assert.equal((await agent.post('/api/wallets').send({ name: 'Rusak', balance: null })).status, 400);
	assert.equal((await agent.post('/api/wallets').send({ name: 'Rusak' })).status, 400);
});

test('H-01 PUT cannot reintroduce a non-numeric balance', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1000 });

	assert.equal((await agent.put(`/api/wallets/${walletId}`).send({ balance: 'abc' })).status, 400);

	const list = await agent.get('/api/wallets');
	assert.equal(list.body.find((w) => w.id === walletId).balance, 1000);
});

test('M-01 wallet name and range are validated', async () => {
	const { agent } = await signedIn();

	assert.equal((await agent.post('/api/wallets').send({ name: '', balance: 1000 })).status, 400);
	assert.equal((await agent.post('/api/wallets').send({ balance: 1000 })).status, 400);
	assert.equal((await agent.post('/api/wallets').send({ name: 'A'.repeat(500), balance: 1000 })).status, 400);
	assert.equal((await agent.post('/api/wallets').send({ name: 'Neg', balance: -5000 })).status, 400);
	assert.equal((await agent.post('/api/wallets').send({ name: 'F', balance: 100, frozen: 500 })).status, 400);
});

/* ------------------------------------------------- H-02: real dates */

test('H-02 impossible transaction dates are rejected', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 10_000_000 });

	for (const date of ['2026-02-30', '2026-13-45', '2026-11-31', '9999-99-99', '0000-00-00', '2026-1-1']) {
		const res = await agent.post('/api/transactions').send({
			date, amount: 1000, type: 'expense', walletId
		});
		assert.equal(res.status, 400, `${date} should be rejected but got ${res.status}`);
	}

	// The wallet must not have moved either.
	const list = await agent.get('/api/wallets');
	assert.equal(list.body.find((w) => w.id === walletId).balance, 10_000_000);
});

test('H-02 a real leap day is still accepted', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const res = await agent.post('/api/transactions').send({
		date: '2028-02-29', amount: 1000, type: 'expense', walletId
	});
	assert.equal(res.status, 201);
});

test('H-02 PUT cannot move a transaction to an impossible date', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const created = await agent.post('/api/transactions').send({
		date: '2028-01-10', amount: 1000, type: 'expense', walletId
	});
	assert.equal(created.status, 201);

	const res = await agent.put(`/api/transactions/${created.body.id}`).send({
		date: '2028-02-30', amount: 1000, type: 'expense', walletId
	});
	assert.equal(res.status, 400);
});

/* ------------------------------------------------- M-05: goal dates */

test('M-05 a goal target date in the past is rejected', async () => {
	const { agent } = await signedIn();
	await seedWallet(agent, { balance: 1_000_000, frozen: 500_000 });

	const past = await agent.post('/api/goals').send({
		name: 'Telat', targetAmount: 1000, currentAmount: 0, targetDate: '2020-01-01'
	});
	assert.equal(past.status, 400);
	assert.match(past.body.error, /sudah lewat/i);

	const impossible = await agent.post('/api/goals').send({
		name: 'Mustahil', targetAmount: 1000, currentAmount: 0, targetDate: '2026-02-30'
	});
	assert.equal(impossible.status, 400);

	const ok = await agent.post('/api/goals').send({
		name: 'Liburan', targetAmount: 1000, currentAmount: 0, targetDate: FUTURE
	});
	assert.equal(ok.status, 201);
});

/* ------------------------------------------------- M-02: settings range */

test('M-02 out-of-range temperature is refused instead of silently clamped', async () => {
	const { agent } = await signedIn();

	const res = await agent.put('/api/settings').send({ temperature: 99 });
	assert.equal(res.status, 400);
	assert.match(res.body.error, /antara 0 dan 2/);

	// A value in range still saves.
	assert.equal((await agent.put('/api/settings').send({ temperature: 1.2 })).status, 200);
	const settings = await agent.get('/api/settings');
	assert.equal(settings.body.temperature, 1.2);
});

/* ------------------------------------------------- L-03: chat history */

test('L-03 an unconfigured chat writes no history', async () => {
	const { agent } = await signedIn();

	const res = await agent.post('/api/chat').send({ message: 'berapa saldo saya?' });
	assert.equal(res.status, 409);

	const history = await agent.get('/api/chat');
	assert.equal(history.body.messages.length, 0);
});

/* ------------------------------------------------- L-04: CSV injection */

test('L-04 exported CSV neutralises formula-leading cells', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	await agent.post('/api/transactions').send({
		date: '2028-07-03', amount: 2000, type: 'expense', walletId,
		description: "=cmd|'/c calc'!A1"
	});
	// A plus sign is a formula lead too, and a plain description must survive.
	await agent.post('/api/transactions').send({
		date: '2028-07-04', amount: 1000, type: 'expense', walletId,
		description: '+1 (0812) bukan formula'
	});

	const res = await agent.get(`/export/${userId}/2028-07/csv`);
	assert.equal(res.status, 200);

	const csv = res.text;
	assert.ok(csv.includes("'=cmd"), 'the formula must be prefixed so Excel treats it as text');
	assert.ok(csv.includes("'+1"), 'a leading plus must be neutralised too');
	assert.ok(!/(^|,)="?=cmd/m.test(csv), 'no cell may start with a bare =');
});

/* ------------------------------------------------- M-04: transfer default */

test('M-04 the transfer form never preselects the same wallet twice', () => {
	// Static check: both pickers used to default to the first wallet, so the form
	// opened in a state the API must reject.
	const js = fs.readFileSync(
		path.join(__dirname, '..', 'view', 'assets', 'js', 'wallets.js'),
		'utf8'
	);
	assert.match(
		js,
		/to\.value === from\.value/,
		'the transfer destination must be nudged away from the source'
	);
});
