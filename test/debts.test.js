/**
 * Debts and receivables.
 *
 * The interesting part of this feature is not the CRUD: it is that a debt is a
 * promise, not a balance change. These tests pin down both halves of that — the
 * wallet must move when money actually moves, and the monthly income/expense
 * report must NOT move, because borrowing money is not income.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'money-tracker-debts-'));
process.env.SQLITE_FILE = path.join(tmpDir, 'debts.db');

const request = require('supertest');
const app = require('../server');

let counter = 0;

async function signedIn(prefix = 'debt') {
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

async function balanceOf(agent, walletId) {
	const list = await agent.get('/api/wallets');
	return list.body.find((w) => w.id === walletId).balance;
}

/* -------------------------------------------------------------- create */

test('a debt can be recorded without touching any wallet', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const res = await agent.post('/api/debts').send({
		direction: 'payable',
		counterparty: 'Budi',
		amount: 500_000,
		walletId,
		dueDate: '2030-06-01',
	});

	assert.equal(res.status, 201);
	assert.equal(res.body.direction, 'payable');
	assert.equal(res.body.amount, 500_000);
	assert.equal(res.body.remaining, 500_000);
	assert.equal(res.body.paid, 0);
	assert.equal(res.body.status, 'open');
	assert.equal(res.body.disbursed, false);

	// No money has moved yet: the promise alone changes nothing.
	assert.equal(await balanceOf(agent, walletId), 1_000_000);

	const list = await agent.get('/api/debts');
	assert.equal(list.body.debts.length, 1);
	assert.equal(list.body.summary.payable, 500_000);
	assert.equal(list.body.summary.receivable, 0);
	assert.equal(list.body.summary.netWorthDelta, -500_000);
	assert.equal(list.body.summary.openCount, 1);
});

test('a debt needs a direction, a name and a positive amount', async () => {
	const { agent } = await signedIn();

	assert.equal((await agent.post('/api/debts').send({ counterparty: 'X', amount: 1000 })).status, 400);
	assert.equal((await agent.post('/api/debts').send({ direction: 'utang', counterparty: 'X', amount: 1000 })).status, 400);
	assert.equal((await agent.post('/api/debts').send({ direction: 'payable', amount: 1000 })).status, 400);
	assert.equal((await agent.post('/api/debts').send({ direction: 'payable', counterparty: '   ', amount: 1000 })).status, 400);
	assert.equal((await agent.post('/api/debts').send({ direction: 'payable', counterparty: 'X', amount: 0 })).status, 400);
	assert.equal((await agent.post('/api/debts').send({ direction: 'payable', counterparty: 'X', amount: -5 })).status, 400);
	assert.equal((await agent.post('/api/debts').send({ direction: 'payable', counterparty: 'X', amount: 'abc' })).status, 400);
	// An impossible calendar date must be refused, not stored.
	assert.equal((await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'X', amount: 1000, dueDate: '2030-02-30',
	})).status, 400);
});

test('a debt cannot point at another user wallet', async () => {
	const a = await signedIn('debtA');
	const b = await signedIn('debtB');
	const walletB = await seedWallet(b.agent, { balance: 1000 });

	const res = await a.agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 1000, walletId: walletB,
	});
	assert.equal(res.status, 404);
});

/* ------------------------------------------------------------ disburse */

test('disbursing a payable brings the loan into the wallet without counting as income', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 500_000, walletId,
	});
	const debtId = created.body.id;

	const res = await agent.post(`/api/debts/${debtId}/disburse`).send({ date: '2031-01-10' });
	assert.equal(res.status, 201);
	assert.equal(res.body.debt.disbursed, true);

	// The wallet really did receive the money.
	assert.equal(await balanceOf(agent, walletId), 1_500_000);

	// But monthly income must NOT include it: this is a loan, not earnings.
	const income = await agent.get(`/api/analytics/income-expense/${userId}/2031-01`);
	assert.equal(income.body.totalIncome, 0);
	assert.equal(income.body.totalExpense, 0);

	// The transaction exists and is flagged, so the UI can explain the gap.
	const trx = await agent.get(`/api/transactions/${userId}/2031-01`);
	assert.equal(trx.body.length, 1);
	assert.equal(trx.body[0].excludeFromStats, true);
	assert.equal(trx.body[0].type, 'income');
	assert.equal(trx.body[0].category, 'Utang');

	// Disbursing twice is refused rather than double-crediting the wallet.
	assert.equal((await agent.post(`/api/debts/${debtId}/disburse`).send({ date: '2031-01-10' })).status, 409);
	assert.equal(await balanceOf(agent, walletId), 1_500_000);
});

test('disbursing a receivable takes the lent money out of the wallet', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'receivable', counterparty: 'Sari', amount: 300_000, walletId,
	});

	const res = await agent.post(`/api/debts/${created.body.id}/disburse`).send({ date: '2031-02-05' });
	assert.equal(res.status, 201);
	assert.equal(await balanceOf(agent, walletId), 700_000);

	const spent = await agent.get(`/api/analytics/income-expense/${userId}/2031-02`);
	assert.equal(spent.body.totalExpense, 0, 'lending is not spending');
});

test('disbursing refuses when the wallet cannot cover a loan', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 100_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'receivable', counterparty: 'Sari', amount: 500_000, walletId,
	});

	const res = await agent.post(`/api/debts/${created.body.id}/disburse`).send({});
	assert.equal(res.status, 400);
	assert.match(res.body.error, /Saldo tidak mencukupi/);
});

/* ------------------------------------------------------------- payments */

test('paying a payable moves money out and settles when the remainder is gone', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 2_000_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 500_000, walletId,
	});
	const debtId = created.body.id;

	await agent.post(`/api/debts/${debtId}/disburse`).send({ date: '2031-03-01' });
	assert.equal(await balanceOf(agent, walletId), 2_500_000);

	// Partial repayment.
	const partial = await agent.post(`/api/debts/${debtId}/payments`).send({
		amount: 200_000, date: '2031-03-10',
	});
	assert.equal(partial.status, 201);
	assert.equal(partial.body.debt.paid, 200_000);
	assert.equal(partial.body.debt.remaining, 300_000);
	assert.equal(partial.body.debt.status, 'open');
	assert.equal(await balanceOf(agent, walletId), 2_300_000);

	// The rest.
	const rest = await agent.post(`/api/debts/${debtId}/payments`).send({
		amount: 300_000, date: '2031-03-20',
	});
	assert.equal(rest.body.debt.remaining, 0);
	assert.equal(rest.body.debt.status, 'settled');
	assert.equal(await balanceOf(agent, walletId), 2_000_000);

	// Repaying a debt is not spending.
	const spent = await agent.get(`/api/analytics/income-expense/${userId}/2031-03`);
	assert.equal(spent.body.totalExpense, 0);

	// Nothing left to pay.
	assert.equal((await agent.post(`/api/debts/${debtId}/payments`).send({ amount: 1 })).status, 409);
});

test('a payment larger than the remainder is refused', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });
	const created = await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 100_000, walletId,
	});

	const res = await agent.post(`/api/debts/${created.body.id}/payments`).send({ amount: 150_000 });
	assert.equal(res.status, 400);
	assert.equal(res.body.remaining, 100_000);
});

test('collecting a receivable brings money in and settles the note', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'receivable', counterparty: 'Sari', amount: 400_000, walletId,
	});
	const debtId = created.body.id;

	await agent.post(`/api/debts/${debtId}/disburse`).send({ date: '2031-04-01' });
	assert.equal(await balanceOf(agent, walletId), 600_000);

	const paid = await agent.post(`/api/debts/${debtId}/payments`).send({
		amount: 400_000, date: '2031-04-15',
	});
	assert.equal(paid.body.debt.status, 'settled');
	assert.equal(await balanceOf(agent, walletId), 1_000_000);

	const income = await agent.get(`/api/analytics/income-expense/${userId}/2031-04`);
	assert.equal(income.body.totalIncome, 0, 'being repaid is not income');
});

test('removing a payment reverses the wallet and reopens the note', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 1_000_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 300_000, walletId,
	});
	const debtId = created.body.id;

	await agent.post(`/api/debts/${debtId}/payments`).send({ amount: 300_000, date: '2031-05-02' });
	assert.equal(await balanceOf(agent, walletId), 700_000);

	const undo = await agent.delete(`/api/debts/${debtId}/payments/0`);
	assert.equal(undo.status, 200);
	assert.equal(undo.body.debt.status, 'open');
	assert.equal(undo.body.debt.paid, 0);
	assert.equal(await balanceOf(agent, walletId), 1_000_000, 'the wallet goes back');

	// The ledger row is gone too, not orphaned.
	const trx = await agent.get(`/api/transactions/${(await agent.get('/api/auth/me')).body.user.userId}/2031-05`);
	assert.equal(trx.body.length, 0);
});

/* --------------------------------------------------------- summary/rules */

test('the summary separates open from settled and spots overdue notes', async () => {
	const { agent } = await signedIn();

	await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Lama', amount: 100_000, dueDate: '2020-01-01',
	});
	await agent.post('/api/debts').send({
		direction: 'receivable', counterparty: 'Nanti', amount: 250_000, dueDate: '2099-12-31',
	});

	const summary = (await agent.get('/api/debts')).body.summary;
	assert.equal(summary.payable, 100_000);
	assert.equal(summary.receivable, 250_000);
	assert.equal(summary.netWorthDelta, 150_000);
	assert.equal(summary.overdueCount, 1, 'the 2020 due date is already past');
	assert.equal(summary.overdueAmount, 100_000);
});

test('the list can be filtered by direction and status', async () => {
	const { agent } = await signedIn();

	const walletId = await seedWallet(agent, { balance: 10_000_000 });
	await agent.post('/api/debts').send({ direction: 'payable', counterparty: 'A', amount: 1000 });
	await agent.post('/api/debts').send({ direction: 'receivable', counterparty: 'B', amount: 2000, walletId });

	const payableOnly = await agent.get('/api/debts?direction=payable');
	assert.equal(payableOnly.body.debts.length, 1);
	assert.equal(payableOnly.body.debts[0].counterparty, 'A');

	// The summary describes the whole set, not the filtered slice.
	assert.equal(payableOnly.body.summary.payable, 1000);
	assert.equal(payableOnly.body.summary.receivable, 2000);
});

test('editing below the amount already paid is refused', async () => {
	const { agent } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 5_000_000 });

	const created = await agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 500_000, walletId,
	});
	const debtId = created.body.id;

	await agent.post(`/api/debts/${debtId}/payments`).send({ amount: 300_000, date: '2031-06-01' });

	const tooSmall = await agent.put(`/api/debts/${debtId}`).send({ amount: 200_000 });
	assert.equal(tooSmall.status, 400);
	assert.match(tooSmall.body.error, /sudah dibayar/);

	// Raising it is fine and the status is recomputed.
	const raised = await agent.put(`/api/debts/${debtId}`).send({ amount: 800_000 });
	assert.equal(raised.status, 200);
	assert.equal(raised.body.remaining, 500_000);
	assert.equal(raised.body.status, 'open');
});

test('a debt cannot be touched by another user', async () => {
	const a = await signedIn('debtOwnA');
	const b = await signedIn('debtOwnB');

	const created = await a.agent.post('/api/debts').send({
		direction: 'payable', counterparty: 'Budi', amount: 100_000,
	});
	const id = created.body.id;

	assert.equal((await b.agent.get('/api/debts')).body.debts.length, 0);
	assert.equal((await b.agent.put(`/api/debts/${id}`).send({ amount: 1 })).status, 404);
	assert.equal((await b.agent.delete(`/api/debts/${id}`)).status, 404);
	assert.equal((await b.agent.post(`/api/debts/${id}/payments`).send({ amount: 1 })).status, 404);
	assert.equal((await b.agent.post(`/api/debts/${id}/disburse`).send({})).status, 404);
});

/* ------------------------------------------------------------ integration */

test('debt transactions are left out of budget usage too', async () => {
	const { agent, userId } = await signedIn();
	const walletId = await seedWallet(agent, { balance: 5_000_000 });

	await agent.post('/api/budgeting').send({
		month: '2031-07',
		categories: [{ name: 'Utang', total: 1_000_000, subcategories: [{ name: 'Budi', amount: 1_000_000 }] }],
	});

	const created = await agent.post('/api/debts').send({
		direction: 'receivable', counterparty: 'Budi', amount: 400_000, walletId,
	});
	// Lending out money lands as an expense tagged Utang/Budi; it must not eat the
	// budget line, because it is not consumption.
	await agent.post(`/api/debts/${created.body.id}/disburse`).send({ date: '2031-07-10' });

	const budget = await agent.get(`/api/budgeting/${userId}/2031-07`);
	assert.equal(budget.body.categories[0].subcategories[0].used, 0);

	const compare = await agent.get(`/api/analytics/budget-vs-actual/${userId}/2031-07`);
	assert.equal(compare.body[0].actual, 0);
});
