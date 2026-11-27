/**
 * Actual spending per budget line.
 *
 * Why this exists: the stored `subcategories[].used` counter and the
 * `analytics/budget-vs-actual` endpoint were two separate answers to the same
 * question. The counter only moved when a transaction was written *and* the
 * budget already existed, so recording an expense first and setting the budget
 * afterwards left the Anggaran page showing Rp0 while the Dashboard showed the
 * real spend. Deriving the figure from the ledger removes the chance of them
 * disagreeing: there is now one source of truth and `used` is never read.
 */

'use strict';

const { firestore } = require('../db/firestore');
const { isStatExcluded } = require('./transaction-stats');

const db = firestore();

/** The YYYY-MM prefix a date belongs to. */
function monthOf(date) {
	return String(date || '').slice(0, 7);
}

/**
 * Expense totals for one month, keyed two ways so either page can look up what
 * it needs without re-scanning:
 *
 *   byLine: { 'Kategori\u0000Subkategori': total }   — exact budget line
 *   bySub:  { 'Subkategori': total }                 — legacy key used by the
 *                                                      budget-vs-actual endpoint
 */
async function expenseTotalsForMonth(userId, month) {
	const snapshot = await db
		.collection('transactions')
		.where('userId', '==', userId)
		.where('date', '>=', `${month}-01`)
		.where('date', '<=', `${month}-31`)
		.get();

	const byLine = {};
	const bySub = {};

	for (const doc of snapshot.docs) {
		const trx = doc.data();
		if (trx.type !== 'expense') continue;
		if (isStatExcluded(trx)) continue;

		const amount = Number(trx.amount) || 0;
		const category = trx.category || '';
		const subcategory = trx.subcategory || '';
		if (!subcategory) continue;

		const lineKey = `${category}\u0000${subcategory}`;
		byLine[lineKey] = (byLine[lineKey] || 0) + amount;
		bySub[subcategory] = (bySub[subcategory] || 0) + amount;
	}

	return { byLine, bySub };
}

/**
 * The same categories structure with every `used` filled in from the ledger.
 *
 * Callers that already have the budget document use this instead of reading the
 * stored counter, so the number they render matches the dashboard exactly.
 */
async function withActualUsage(userId, month, categories) {
	if (!Array.isArray(categories) || categories.length === 0) return categories;

	const { byLine } = await expenseTotalsForMonth(userId, month);

	return categories.map((category) => ({
		...category,
		subcategories: (category.subcategories || []).map((sub) => ({
			...sub,
			used: byLine[`${category.name}\u0000${sub.name}`] || 0,
		})),
	}));
}

module.exports = { expenseTotalsForMonth, withActualUsage, monthOf };
