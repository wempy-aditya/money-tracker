/**
 * portfolio.js — holdings whose value floats with the market.
 *
 * The page never stores or computes a "current value" of its own: the server
 * sends `marketValue`, `unrealized`, and the totals already reconciled, and this
 * file only formats them. That way the number on screen cannot disagree with the
 * number the API reports, which is the whole point of the feature.
 */
(function () {
	'use strict';

	var API = '/api/portfolio';
	var KINDS = [
		{ value: 'stock', label: 'Saham' },
		{ value: 'crypto', label: 'Kripto' },
		{ value: 'commodity', label: 'Komoditas' },
		{ value: 'fund', label: 'Reksa dana' },
		{ value: 'other', label: 'Lainnya' }
	];

	var holdings = [];
	var editingId = null;
	var deletingId = null;
	var symbolTimer = null;

	var $ = function (id) {
		return document.getElementById(id);
	};

	function setText(id, value) {
		var node = $(id);
		if (node) node.textContent = value;
	}

	function money(value) {
		return App.formatRupiah(Number(value) || 0);
	}

	function signedMoney(value) {
		var n = Number(value) || 0;
		return (n >= 0 ? '+' : '−') + App.formatRupiah(Math.abs(n));
	}

	function percent(value) {
		if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
		var n = Number(value);
		return (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(2).replace('.', ',') + '%';
	}

	/** Quantities can be fractional (0.5 BTC) or large (10.000 lembar). */
	function quantity(value) {
		var n = Number(value) || 0;
		return n.toLocaleString('id-ID', { maximumFractionDigits: 8 });
	}

	/* ------------------------------------------------------------- summary */

	function renderSummary(summary) {
		setText('marketValue', money(summary.marketValue));
		setText('unrealized', signedMoney(summary.unrealized));
		setText('unrealizedPercent', percent(summary.unrealizedPercent));
		setText('totalCost', money(summary.cost));
		setText('dayChange', signedMoney(summary.dayChange));
		setText('dayChangePercent', percent(summary.dayChangePercent));

		var gain = Number(summary.unrealized) || 0;
		var card = $('unrealizedCard');
		if (card) {
			card.className = 'stat ' + (gain > 0 ? 'stat--positive' : gain < 0 ? 'stat--negative' : '');
		}

		var day = Number(summary.dayChange) || 0;
		var dayCard = $('dayChangeCard');
		if (dayCard) {
			dayCard.className = 'stat ' + (day > 0 ? 'stat--positive' : day < 0 ? 'stat--negative' : '');
		}

		// The hint has to state how much of the portfolio is actually priced: a total
		// that silently omits a position is worse than no total.
		if (summary.positions === 0) {
			setText('valueHint', 'Belum ada aset');
		} else if (summary.unpricedCount > 0) {
			setText('valueHint',
				summary.pricedCount + ' dari ' + summary.positions + ' aset punya harga');
		} else if (summary.staleCount > 0) {
			setText('valueHint', summary.staleCount + ' harga memakai data lama');
		} else {
			setText('valueHint', summary.positions + ' aset, harga terkini');
		}

		setText('costHint', summary.positions === 0
			? 'Harga beli rata-rata'
			: 'dari ' + summary.positions + ' aset');

		renderAllocation(summary.allocation);
	}

	function renderAllocation(allocation) {
		var block = $('allocationBlock');
		var bar = $('allocBar');
		var legend = $('allocLegend');
		if (!block || !bar || !legend) return;

		if (!allocation || allocation.length === 0) {
			block.hidden = true;
			return;
		}

		block.hidden = false;

		// One accent per series is not possible here, so the segments use a fixed
		// opacity ramp: the largest slice is the accent, the rest recede. No new
		// colours are invented, which keeps the theme's single-accent rule.
		bar.innerHTML = allocation.map(function (entry, index) {
			var opacity = index === 0 ? 1 : Math.max(0.2, 0.75 - index * 0.15);
			return '<span class="alloc-bar__seg" style="width:' + entry.percent.toFixed(2) +
				'%;background:var(--accent);opacity:' + opacity.toFixed(2) + '"></span>';
		}).join('');

		legend.innerHTML = allocation.map(function (entry, index) {
			var opacity = index === 0 ? 1 : Math.max(0.2, 0.75 - index * 0.15);
			return '<span><span class="alloc-legend__dot" style="background:var(--accent);opacity:' +
				opacity.toFixed(2) + '"></span>' +
				App.escapeHtml(entry.label) + ' ' + entry.percent.toFixed(1).replace('.', ',') + '%</span>';
		}).join('');
	}

	/* ---------------------------------------------------------------- list */

	function visibleHoldings() {
		var kind = $('filterKind').value;
		return kind ? holdings.filter(function (h) { return h.kind === kind; }) : holdings;
	}

	function renderHoldings() {
		var host = $('holdingsList');
		if (!host) return;

		var rows = visibleHoldings();

		if (rows.length === 0) {
			host.innerHTML = '<div class="card"><div class="card__body">' +
				'<div class="empty">' +
				'<div class="empty__title">' +
				(holdings.length === 0 ? 'Belum ada aset' : 'Tidak ada aset jenis ini') +
				'</div>' +
				'<p>' + (holdings.length === 0
					? 'Tambahkan saham, kripto, atau instrumen lain. Nilainya akan mengikuti harga pasar.'
					: 'Ubah filter untuk melihat aset lain.') + '</p>' +
				'</div></div></div>';
			return;
		}

		host.innerHTML = rows.map(function (holding) {
			var gain = Number(holding.unrealized) || 0;

			var badges = '<span class="badge">' + App.escapeHtml(holding.kindLabel || holding.kind) + '</span>';
			if (!holding.priced) {
				badges += '<span class="badge" style="background:var(--warning-soft);color:var(--warning)">' +
					'Harga tidak tersedia</span>';
			} else if (holding.stale) {
				badges += '<span class="badge" title="Harga tidak bisa diperbarui">Data lama</span>';
			}

			var figures = holding.priced
				? '<div class="holding__figures">' +
						'<span class="holding__value">' + money(holding.marketValue) + '</span>' +
						'<span class="holding__price">@ ' + money(holding.price) + '</span>' +
					'</div>'
				: '<div class="holding__figures">' +
						'<span class="holding__value">—</span>' +
						'<span class="holding__price">' + App.escapeHtml(holding.priceError || '') + '</span>' +
					'</div>';

			var gainLine = holding.priced
				? '<div class="holding__meta">' +
						'<span class="' + (gain > 0 ? 'text-positive' : gain < 0 ? 'text-negative' : '') + '">' +
							signedMoney(gain) + ' (' + percent(holding.unrealizedPercent) + ')' +
						'</span>' +
						'<span>modal ' + money(holding.cost) + '</span>' +
					'</div>'
				: '<div class="holding__meta"><span>modal ' + money(holding.cost) + '</span></div>';

			var qtyLine = '<div class="holding__meta">' +
				'<span>' + quantity(holding.quantity) + ' unit</span>' +
				'<span>beli rata-rata ' + money(holding.averagePrice) + '</span>' +
				(holding.changePercent !== null && holding.changePercent !== undefined
					? '<span>hari ini ' + percent(holding.changePercent) + '</span>'
					: '') +
				'</div>';

			return '<div class="card' + (holding.priced ? '' : ' holding--unpriced') + '">' +
				'<div class="card__body">' +
					'<div class="holding__top">' +
						'<div>' +
							'<h2 class="holding__symbol">' + App.escapeHtml(holding.displaySymbol || holding.symbol) + '</h2>' +
							'<span class="holding__name">' + App.escapeHtml(holding.name || '') + '</span>' +
						'</div>' +
					'</div>' +
					'<div class="holding__meta">' + badges + '</div>' +
					figures + gainLine + qtyLine +
					(holding.note ? '<p class="holding__meta">' + App.escapeHtml(holding.note) + '</p>' : '') +
					'<div class="holding__actions">' +
						'<button class="btn btn--ghost" type="button" onclick="openEditModal(' +
							JSON.stringify(holding.id).replace(/"/g, '&quot;') + ')"' +
							'>Ubah</button>' +
						'<button class="btn btn--danger-ghost" type="button" onclick="openDeleteModal(' +
							JSON.stringify(holding.id).replace(/"/g, '&quot;') + ')"' +
							'>Hapus</button>' +
					'</div>' +
				'</div>' +
			'</div>';
		}).join('');
	}

	/* ------------------------------------------------------------- loading */

	function load() {
		return App.api(API)
			.then(function (data) {
				holdings = data.holdings || [];
				renderSummary(data.summary);
				renderHoldings();
			})
			.catch(function (error) {
				App.toast(error.message, 'error');
			});
	}

	window.refreshPrices = function () {
		var button = $('refreshBtn');
		if (button) button.disabled = true;
		return load().then(function () {
			if (button) button.disabled = false;
			App.toast('Harga diperbarui.', 'success');
		}).catch(function () {
			if (button) button.disabled = false;
		});
	};

	/* --------------------------------------------------------------- forms */

	/**
	 * Resolves what was typed and shows the real name and price.
	 *
	 * Catching a typo here is much cheaper than catching it after the row exists as
	 * an unpriced holding.
	 */
	function peekSymbol() {
		var input = $('holdingSymbol');
		var hint = $('symbolHint');
		var value = input.value.trim();

		if (!value) {
			hint.textContent = 'Saham IDX cukup kodenya (INET). Kripto pakai pasangan (BTC-USD). Emas GC=F.';
			return;
		}

		App.api(API + '/quote/' + encodeURIComponent(value))
			.then(function (quote) {
				hint.textContent = quote.name + ' · ' + money(quote.priceIdr) +
					(quote.changePercent !== null ? ' (' + percent(quote.changePercent) + ' hari ini)' : '');
			})
			.catch(function () {
				hint.textContent = 'Simbol tidak dikenal. Periksa lagi kodenya.';
			});
	}

	window.openAddModal = function () {
		editingId = null;
		$('holdingForm').reset();
		$('holdingSymbol').disabled = false;
		$('holdingKind').disabled = false;
		$('holdingSubmit').textContent = 'Simpan';
		$('formModalTitle').textContent = 'Tambah aset';
		$('formModalDesc').textContent = 'Nilai pasar dihitung otomatis dari harga terkini.';
		$('symbolHint').textContent = 'Saham IDX cukup kodenya (INET). Kripto pakai pasangan (BTC-USD). Emas GC=F.';
		App.openModal('formModal');
	};

	window.openEditModal = function (id) {
		var holding = holdings.find(function (h) { return h.id === id; });
		if (!holding) return;

		editingId = id;
		$('holdingSymbol').value = holding.displaySymbol || holding.symbol;
		$('holdingSymbol').disabled = true;
		$('holdingKind').value = holding.kind;
		$('holdingKind').disabled = false;
		$('holdingQuantity').value = holding.quantity;
		$('holdingAveragePrice').value = holding.averagePrice;
		$('holdingNote').value = holding.note || '';
		$('holdingSubmit').textContent = 'Perbarui';
		$('formModalTitle').textContent = 'Ubah aset';
		$('formModalDesc').textContent = 'Simbol tidak bisa diubah; hapus dan buat baru bila salah.';
		$('symbolHint').textContent = holding.symbol;
		App.openModal('formModal');
	};

	window.closeFormModal = function () {
		$('holdingSymbol').disabled = false;
		$('holdingKind').disabled = false;
		App.closeModal('formModal');
	};

	/* -------------------------------------------------------------- delete */

	window.openDeleteModal = function (id) {
		var holding = holdings.find(function (h) { return h.id === id; });
		if (!holding) return;

		deletingId = id;
		$('deleteDesc').textContent = 'Hapus ' + (holding.displaySymbol || holding.symbol) +
			' dari portofolio? Transaksi pembelian yang sudah tercatat TIDAK ikut dihapus.';
		App.openModal('deleteModal');
	};

	window.closeDeleteModal = function () {
		App.closeModal('deleteModal');
		deletingId = null;
	};

	window.confirmDelete = function () {
		if (!deletingId) return;
		return App.api(API + '/' + encodeURIComponent(deletingId), { method: 'DELETE' })
			.then(function () {
				App.closeModal('deleteModal');
				deletingId = null;
				App.toast('Aset dihapus.', 'success');
				return load();
			})
			.catch(function (error) {
				App.toast(error.message, 'error');
			});
	};

	/* ---------------------------------------------------------------- boot */

	document.addEventListener('DOMContentLoaded', function () {
		$('filterKind').addEventListener('change', renderHoldings);

		$('holdingSymbol').addEventListener('input', function () {
			clearTimeout(symbolTimer);
			symbolTimer = setTimeout(peekSymbol, 500);
		});

		$('holdingForm').addEventListener('submit', function (event) {
			event.preventDefault();
			var button = $('holdingSubmit');
			button.disabled = true;

			var body = {
				kind: $('holdingKind').value,
				quantity: Number($('holdingQuantity').value),
				averagePrice: Number($('holdingAveragePrice').value),
				note: $('holdingNote').value
			};

			var request;
			if (editingId) {
				request = App.api(API + '/' + encodeURIComponent(editingId), { method: 'PUT', body: body });
			} else {
				body.symbol = $('holdingSymbol').value;
				request = App.api(API, { method: 'POST', body: body });
			}

			request
				.then(function () {
					App.closeModal('formModal');
					App.toast(editingId ? 'Aset diperbarui.' : 'Aset ditambahkan.', 'success');
					editingId = null;
					return load();
				})
				.catch(function (error) {
					App.toast(error.message, 'error');
				})
				.finally(function () {
					button.disabled = false;
				});
		});

		App.api('/api/auth/me')
			.then(function (data) {
				$('currentUser').textContent = data.user.username;
			})
			.catch(function () { /* App.api handles the redirect. */ });

		load();
	});
})();
