/**
 * Portfolio: shares, crypto, and other priced instruments.
 *
 * The one rule this file is built around: **the value of a holding is never
 * stored**. A holding stores what does not change — the symbol, the quantity and
 * the average buy price — and the value is `qty × live price`, recomputed on
 * every read. That is what makes the figure float.
 *
 * A holding is deliberately NOT a wallet. When you buy 100 lots of INET, the cash
 * leaves your wallet and becomes an asset; if the portfolio value were also added
 * to a wallet balance, the same rupiah would be counted twice. So the portfolio
 * stands beside the wallets and only meets them in net worth.
 */

'use strict';

const express = require('express');
const router = express.Router();
const { firestore } = require('../db/firestore');
const { normaliseSymbol, quotes, isIdxEquity, PriceError } = require('../lib/prices');

const db = firestore();
const holdingsCollection = db.collection('holdings');

const ownerOf = (req) => req.auth.userId;

/** The instrument kinds the UI offers; free-form types would be unvalidatable. */
const KINDS = ['stock', 'crypto', 'commodity', 'fund', 'other'];

const KIND_LABEL = {
	stock: 'Saham',
	crypto: 'Kripto',
	commodity: 'Komoditas',
	fund: 'Reksa dana',
	other: 'Lainnya',
};

function readText(value, field, max = 120) {
	if (typeof value !== 'string' || value.trim() === '') {
		return { error: `${field} wajib diisi` };
	}
	const text = value.trim();
	if (text.length > max) return { error: `${field} maksimal ${max} karakter` };
	return { value: text };
}

function readNumber(value, field, { min = 0, exclusive = false } = {}) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return { error: `${field} harus berupa angka` };
	if (exclusive ? parsed <= min : parsed < min) {
		return { error: `${field} harus lebih besar dari ${min}` };
	}
	return { value: parsed };
}

/**
 * A holding plus its live valuation.
 *
 * `price` may be missing when the quote failed; the row is then returned with
 * `priced: false` and the reason, instead of being hidden or valued at zero.
 * Showing a broken row is honest; showing 0 makes the total quietly wrong.
 */
function present(doc, quote) {
	const data = doc.data();
	const quantity = Number(data.quantity) || 0;
	const averagePrice = Number(data.averagePrice) || 0;
	const cost = quantity * averagePrice;

	const priced = Boolean(quote && Number.isFinite(quote.priceIdr));
	const price = priced ? quote.priceIdr : null;
	const marketValue = priced ? quantity * price : null;
	const unrealized = priced ? marketValue - cost : null;
	const unrealizedPercent = priced && cost > 0 ? (unrealized / cost) * 100 : null;

	return {
		id: doc.id,
		symbol: data.symbol,
		displaySymbol: data.displaySymbol || data.symbol,
		name: data.name || (quote && quote.name) || data.symbol,
		kind: data.kind,
		kindLabel: KIND_LABEL[data.kind] || data.kind,
		quantity,
		averagePrice,
		cost,
		currency: quote ? quote.currency : null,
		price,
		marketValue,
		unrealized,
		unrealizedPercent,
		changePercent: quote ? quote.changePercent : null,
		marketTime: quote ? quote.marketTime : null,
		stale: quote ? quote.stale === true : false,
		ageSeconds: quote ? quote.ageSeconds ?? null : null,
		priced,
		priceError: priced ? null : (quote && quote.error) || 'Harga tidak tersedia',
		note: data.note || '',
		createdAt: data.createdAt || null,
		updatedAt: data.updatedAt || null,
	};
}

/**
 * Projects the holdings with their quotes, and totals only what could be priced.
 *
 * `unpricedCount` is returned alongside the totals so the UI can say "3 of 5
 * positions priced" instead of presenting a total that silently omits two.
 */
function summarise(rows) {
	const priced = rows.filter((row) => row.priced);

	const marketValue = priced.reduce((sum, row) => sum + row.marketValue, 0);
	const cost = priced.reduce((sum, row) => sum + row.cost, 0);
	const unrealized = marketValue - cost;
	const dayChange = priced.reduce((sum, row) => {
		if (row.changePercent === null || row.changePercent === undefined) return sum;
		return sum + (row.marketValue * row.changePercent) / (100 + row.changePercent);
	}, 0);

	// Allocation is a share of the priced market value, so it always sums to 100.
	const byKind = {};
	for (const row of priced) {
		const key = row.kind || 'other';
		byKind[key] = (byKind[key] || 0) + row.marketValue;
	}

	return {
		marketValue,
		cost,
		unrealized,
		unrealizedPercent: cost > 0 ? (unrealized / cost) * 100 : null,
		dayChange,
		dayChangePercent: marketValue - dayChange > 0 ? (dayChange / (marketValue - dayChange)) * 100 : null,
		positions: rows.length,
		pricedCount: priced.length,
		unpricedCount: rows.length - priced.length,
		staleCount: priced.filter((row) => row.stale).length,
		allocation: Object.entries(byKind)
			.map(([kind, value]) => ({
				kind,
				label: KIND_LABEL[kind] || kind,
				value,
				percent: marketValue > 0 ? (value / marketValue) * 100 : 0,
			}))
			.sort((a, b) => b.value - a.value),
	};
}

/** Loads one holding and asserts ownership. */
async function ownedHolding(userId, id) {
	const ref = holdingsCollection.doc(id);
	const doc = await ref.get();
	if (!doc.exists || doc.data().userId !== userId) return null;
	return { ref, doc };
}

/* ------------------------------------------------------------------- list */

router.get('/', async (req, res) => {
	try {
		const userId = ownerOf(req);
		const snapshot = await holdingsCollection.where('userId', '==', userId).get();
		const docs = snapshot.docs;

		// One batched pass over the symbols: the price module dedupes and caches,
		// so ten holdings cost one upstream call each at most, and zero when warm.
		const symbolQuotes = docs.length
			? await quotes(docs.map((doc) => doc.data().symbol))
			: {};

		const rows = docs
			.map((doc) => present(doc, symbolQuotes[doc.data().symbol]))
			.sort((a, b) => {
				// Unpriced last, then biggest position first: the order someone
				// actually reads a portfolio.
				if (a.priced !== b.priced) return a.priced ? -1 : 1;
				if (!a.priced) return a.symbol.localeCompare(b.symbol);
				return b.marketValue - a.marketValue;
			});

		res.status(200).json({ holdings: rows, summary: summarise(rows) });
	} catch (error) {
		res.status(error.status || 500).json({ error: error.message });
	}
});

/* ----------------------------------------------------------------- create */

router.post('/', async (req, res) => {
	try {
		const userId = ownerOf(req);
		const { symbol, kind, quantity, averagePrice, name, note } = req.body || {};

		const symbolText = readText(symbol, 'Simbol', 24);
		if (symbolText.error) return res.status(400).json({ error: symbolText.error });

		const normalised = normaliseSymbol(symbolText.value);
		if (!normalised) return res.status(400).json({ error: 'Simbol tidak valid' });

		if (!KINDS.includes(kind)) {
			return res.status(400).json({ error: `Jenis harus salah satu dari: ${KINDS.join(', ')}` });
		}

		const quantityResult = readNumber(quantity, 'Jumlah', { min: 0, exclusive: true });
		if (quantityResult.error) return res.status(400).json({ error: quantityResult.error });

		const priceResult = readNumber(averagePrice, 'Harga beli rata-rata', { min: 0 });
		if (priceResult.error) return res.status(400).json({ error: priceResult.error });

		// One row per symbol: a second row for the same instrument would make the
		// allocation chart and the totals lie. Buying more is an edit.
		const existing = await holdingsCollection
			.where('userId', '==', userId)
			.where('symbol', '==', normalised)
			.get();

		if (!existing.empty) {
			return res.status(409).json({
				error: `Sudah ada catatan untuk ${normalised}. Ubah jumlah di catatan yang ada.`,
			});
		}

		// A quote is fetched now so a typo is caught at creation instead of showing
		// up later as an unpriced row nobody can explain.
		let resolvedName = name ? String(name).trim().slice(0, 120) : '';
		let verified = false;
		try {
			const quoteMap = await quotes([normalised]);
			const q = quoteMap[normalised];
			if (q && q.name && !q.error) {
				verified = true;
				if (!resolvedName) resolvedName = q.name;
			} else if (q && q.error) {
				return res.status(400).json({ error: `Simbol tidak bisa diverifikasi: ${q.error}` });
			}
		} catch (error) {
			if (error instanceof PriceError) {
				return res.status(400).json({ error: `Simbol tidak bisa diverifikasi: ${error.message}` });
			}
			throw error;
		}

		const now = new Date().toISOString();
		const ref = await holdingsCollection.add({
			userId,
			symbol: normalised,
			// What the user typed, so INET stays readable next to INET.JK.
			displaySymbol: symbolText.value.toUpperCase(),
			name: resolvedName || normalised,
			kind,
			quantity: quantityResult.value,
			averagePrice: priceResult.value,
			note: note ? String(note).trim().slice(0, 300) : '',
			createdAt: now,
			updatedAt: now,
		});

		const doc = await holdingsCollection.doc(ref.id).get();
		const quoteMap = await quotes([doc.data().symbol]);
		res.status(201).json({
			holding: present(doc, quoteMap[doc.data().symbol]),
			verified,
		});
	} catch (error) {
		res.status(error.status || 500).json({ error: error.message });
	}
});

/* ----------------------------------------------------------------- update */

router.put('/:id', async (req, res) => {
	try {
		const userId = ownerOf(req);
		const found = await ownedHolding(userId, req.params.id);
		if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

		const patch = {};

		if (req.body.quantity !== undefined) {
			const result = readNumber(req.body.quantity, 'Jumlah', { min: 0, exclusive: true });
			if (result.error) return res.status(400).json({ error: result.error });
			patch.quantity = result.value;
		}

		if (req.body.averagePrice !== undefined) {
			const result = readNumber(req.body.averagePrice, 'Harga beli rata-rata', { min: 0 });
			if (result.error) return res.status(400).json({ error: result.error });
			patch.averagePrice = result.value;
		}

		if (req.body.kind !== undefined) {
			if (!KINDS.includes(req.body.kind)) {
				return res.status(400).json({ error: `Jenis harus salah satu dari: ${KINDS.join(', ')}` });
			}
			patch.kind = req.body.kind;
		}

		if (req.body.name !== undefined) {
			patch.name = String(req.body.name || '').trim().slice(0, 120);
		}

		if (req.body.note !== undefined) {
			patch.note = String(req.body.note || '').trim().slice(0, 300);
		}

		patch.updatedAt = new Date().toISOString();
		await found.ref.update(patch);

		const doc = await found.ref.get();
		const quoteMap = await quotes([doc.data().symbol]);
		res.status(200).json({ holding: present(doc, quoteMap[doc.data().symbol]) });
	} catch (error) {
		res.status(error.status || 500).json({ error: error.message });
	}
});

/* ----------------------------------------------------------------- delete */

router.delete('/:id', async (req, res) => {
	try {
		const found = await ownedHolding(ownerOf(req), req.params.id);
		if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

		// Deleting the holding does not touch the transactions used to buy it. Those
		// are real cash movements; the portfolio is a separate view of the same money.
		await found.ref.delete();
		res.status(200).json({ message: 'Catatan dihapus' });
	} catch (error) {
		res.status(error.status || 500).json({ error: error.message });
	}
});

/* ------------------------------------------------------------- quote peek */

/**
 * Resolves a symbol without saving anything.
 *
 * Exists so the form can show "INET = Rp178, PT Sinergi Inti Andalan Prima Tbk"
 * while the user types, which catches a typo before it becomes a holding.
 */
router.get('/quote/:symbol', async (req, res) => {
	try {
		const symbolQuote = await quotes([req.params.symbol]);
		const key = Object.keys(symbolQuote)[0];
		if (!key || symbolQuote[key].error) {
			return res.status(404).json({
				error: (symbolQuote[key] && symbolQuote[key].error) || 'Simbol tidak dikenal',
			});
		}
		res.status(200).json(symbolQuote[key]);
	} catch (error) {
		res.status(error.status || 500).json({ error: error.message });
	}
});

module.exports = router;
module.exports.KINDS = KINDS;
module.exports.KIND_LABEL = KIND_LABEL;
module.exports.isIdxEquity = isIdxEquity;
