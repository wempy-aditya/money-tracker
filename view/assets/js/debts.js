/**
 * debts.js — Utang & Piutang frontend.
 *
 * Same shape as the other pages: build rows as strings, wire one form per modal,
 * and let App.api handle the session and error plumbing.
 *
 * The page never computes a balance itself. `remaining` arrives from the server
 * (principal minus payments) and the wallet balance stays the server's business,
 * so this file cannot disagree with the ledger.
 */
(function () {
	'use strict';

	var API = '/api/debts';
	var WALLETS_API = '/api/wallets';

	var debts = [];
	var wallets = [];
	var editingId = null;
	var selectedDebt = null;
	var deletingId = null;

	var $ = function (id) {
		return document.getElementById(id);
	};

	function setText(id, value) {
		var node = $(id);
		if (node) node.textContent = value;
	}

	function formatRupiah(value) {
		return App.formatRupiah(Number(value) || 0);
	}

	function formatDate(value) {
		return value ? App.formatDate(value) : 'tanpa jatuh tempo';
	}

	function todayIso() {
		return new Date().toISOString().slice(0, 10);
	}

	/* ------------------------------------------------------------- summary */

	function renderSummary(summary) {
		setText('totalPayable', formatRupiah(summary.payable));
		setText('totalReceivable', formatRupiah(summary.receivable));
		setText('netWorthDelta', formatRupiah(summary.netWorthDelta));
		setText('overdueAmount', formatRupiah(summary.overdueAmount));

		// Each hint describes its own card. They were previously swapped, so the
		// payable card was captioned with the open count and vice versa.
		setText('payableCount',
			summary.payable > 0 ? 'belum lunas' : 'tidak ada utang terbuka');
		setText('receivableCount',
			summary.receivable > 0 ? 'belum diterima' : 'tidak ada piutang terbuka');
		setText('overdueCount',
			summary.overdueCount === 0 ? 'tidak ada' : summary.overdueCount + ' catatan');

		var card = $('netWorthCard');
		if (card) {
			card.className = 'stat ' + (
				summary.netWorthDelta > 0 ? 'stat--positive'
					: summary.netWorthDelta < 0 ? 'stat--negative'
						: ''
			);
		}
		// Zero is its own case: claiming "posisi berpiutang" when the two sides
		// cancel out is a statement the number does not support.
		setText(
			'netWorthHint',
			summary.netWorthDelta > 0
				? 'Piutang dikurangi utang — Anda di posisi berpiutang'
				: summary.netWorthDelta < 0
					? 'Piutang dikurangi utang — Anda di posisi berutang'
					: 'Piutang dikurangi utang — seimbang'
		);

		var overdueNode = $('overdueAmount');
		if (overdueNode) {
			overdueNode.style.color = summary.overdueCount > 0 ? 'var(--negative)' : '';
		}
	}

	/* ---------------------------------------------------------------- list */

	function renderDebts() {
		var host = $('debtsList');
		if (!host) return;

		if (debts.length === 0) {
			host.innerHTML = '<div class="card"><div class="card__body">' +
				'<div class="empty">' +
				'<div class="empty__title">Belum ada catatan</div>' +
				'<p>Catat utang atau piutang supaya posisi keuangan Anda terlihat utuh.</p>' +
				'</div></div></div>';
			return;
		}

		host.innerHTML = debts.map(function (debt) {
			var settled = debt.status === 'settled';
			var overdue = !settled && debt.dueDate && debt.dueDate < todayIso();
			var progress = debt.amount > 0 ? Math.min(100, (debt.paid / debt.amount) * 100) : 0;

			var badges = '';
			badges += '<span class="badge">' + App.escapeHtml(debt.directionLabel) + '</span>';
			if (settled) badges += '<span class="badge" style="background:var(--positive-soft);color:var(--positive)">Lunas</span>';
			if (overdue) badges += '<span class="badge" style="background:var(--negative-soft);color:var(--negative)">Lewat tempo</span>';
			if (!debt.disbursed) badges += '<span class="badge">Dana belum dicairkan</span>';

			var actions = '';
			if (!settled) {
				if (!debt.disbursed) {
					actions += '<button class="btn btn--secondary" type="button" onclick="openDisburseModal(' +
						JSON.stringify(debt.id).replace(/"/g, '&quot;') + ')"' +
						'>Cairkan dana</button>';
				}
				actions += '<button class="btn btn--primary" type="button" onclick="openPaymentModal(' +
					JSON.stringify(debt.id).replace(/"/g, '&quot;') + ')"' +
					'>Catat pembayaran</button>';
			}
			actions += '<button class="btn btn--ghost" type="button" onclick="openEditModal(' +
				JSON.stringify(debt.id).replace(/"/g, '&quot;') + ')"' +
				'>Ubah</button>';
			actions += '<button class="btn btn--danger-ghost" type="button" onclick="openDeleteModal(' +
				JSON.stringify(debt.id).replace(/"/g, '&quot;') + ')"' +
				'>Hapus</button>';

			return '<div class="card' + (settled ? ' debt-card--settled' : '') + '"><div class="card__body">' +
				'<div class="debt-card__top">' +
				'<h2 class="debt-card__name">' + App.escapeHtml(debt.counterparty) + '</h2>' +
				'</div>' +
				'<div class="debt-card__meta">' + badges + '</div>' +
				'<div class="debt-card__figures">' +
				'<span class="debt-card__remaining">' + formatRupiah(debt.remaining) + '</span>' +
				'<span class="debt-card__of">sisa dari ' + formatRupiah(debt.amount) + '</span>' +
				'</div>' +
				(debt.paid > 0
					? '<div class="debt-card__meta"><span>Sudah dibayar ' + formatRupiah(debt.paid) + '</span></div>' +
					  '<div class="progress" style="margin-top:8px"><div class="progress__bar" style="width:' +
					  progress.toFixed(1) + '%"></div></div>'
					: '') +
				'<div class="debt-card__meta"><span>Jatuh tempo: ' + formatDate(debt.dueDate) + '</span></div>' +
				(debt.description ? '<p class="debt-card__meta">' + App.escapeHtml(debt.description) + '</p>' : '') +
				'<div class="debt-card__actions">' + actions + '</div>' +
				'</div></div>';
		}).join('');
	}

	/* ------------------------------------------------------------- loading */

	function loadWallets() {
		return App.api(WALLETS_API).then(function (data) {
			wallets = data || [];
			renderWalletOptions();
		});
	}

	function renderWalletOptions() {
		var options = wallets.map(function (wallet) {
			return '<option value="' + App.escapeHtml(wallet.id) + '">' +
				App.escapeHtml(wallet.name) + ' (' + App.formatRupiahShort(wallet.balance) + ')</option>';
		}).join('');

		var formWallet = $('debtWallet');
		if (formWallet) {
			var previous = formWallet.value;
			formWallet.innerHTML = '<option value="">Tanpa dompet</option>' + options;
			if (previous) formWallet.value = previous;
		}

		['disburseWallet', 'paymentWallet'].forEach(function (id) {
			var select = $(id);
			if (!select) return;
			var keep = select.value;
			select.innerHTML = options;
			if (keep && wallets.some(function (w) { return w.id === keep; })) {
				select.value = keep;
			}
		});
	}

	function load() {
		return App.api(API + '?direction=' + encodeURIComponent($('filterDirection').value) +
				'&status=' + encodeURIComponent($('filterStatus').value))
			.then(function (data) {
				debts = data.debts || [];
				renderSummary(data.summary);
				renderDebts();
			})
			.catch(function (error) {
				App.toast(error.message, 'error');
			});
	}

	/* --------------------------------------------------------------- forms */

	function syncCounterpartyLabel() {
		var direction = $('debtDirection').value;
		setText('counterpartyLabel', direction === 'payable' ? 'Nama pemberi utang' : 'Nama peminjam');
	}

	window.openAddModal = function (direction) {
		editingId = null;
		$('debtForm').reset();
		$('debtDirection').value = direction === 'receivable' ? 'receivable' : 'payable';
		$('debtDueDate').value = '';
		$('debtSubmit').textContent = 'Simpan';
		$('formModalTitle').textContent = 'Catat utang atau piutang';
		$('formModalDesc').textContent = 'Belum ada uang yang berpindah saat dicatat.';
		syncCounterpartyLabel();
		renderWalletOptions();
		App.openModal('formModal');
	};

	window.openEditModal = function (id) {
		var debt = debts.find(function (d) { return d.id === id; });
		if (!debt) return;

		editingId = id;
		$('debtDirection').value = debt.direction;
		$('debtDirection').disabled = true;
		$('debtCounterparty').value = debt.counterparty;
		$('debtAmount').value = debt.amount;
		$('debtDueDate').value = debt.dueDate || '';
		$('debtDescription').value = debt.description || '';
		$('debtSubmit').textContent = 'Perbarui';
		$('formModalTitle').textContent = 'Edit catatan';
		$('formModalDesc').textContent = 'Nominal tidak boleh lebih kecil dari yang sudah dibayar.';
		syncCounterpartyLabel();
		renderWalletOptions();
		if (debt.walletId) $('debtWallet').value = debt.walletId;
		App.openModal('formModal');
	};

	window.closeFormModal = function () {
		$('debtDirection').disabled = false;
		App.closeModal('formModal');
	};

	/* ------------------------------------------------------------- payment */

	window.openPaymentModal = function (id) {
		var debt = debts.find(function (d) { return d.id === id; });
		if (!debt) return;

		selectedDebt = debt;
		$('paymentForm').reset();
		$('paymentAmount').max = debt.remaining;
		$('paymentAmount').value = debt.remaining;
		$('paymentDate').value = todayIso();
		$('paymentDesc').textContent = debt.direction === 'payable'
			? 'Uang keluar dari dompet Anda untuk membayar ' + debt.counterparty + '.'
			: 'Uang masuk ke dompet Anda dari ' + debt.counterparty + '.';
		$('paymentHint').textContent = 'Sisa ' + formatRupiah(debt.remaining) +
			'. Boleh sebagian; catatan otomatis lunas bila sisa habis.';
		renderWalletOptions();
		if (debt.walletId) $('paymentWallet').value = debt.walletId;
		App.openModal('paymentModal');
	};

	window.closePaymentModal = function () {
		App.closeModal('paymentModal');
		selectedDebt = null;
	};

	/* ------------------------------------------------------------ disburse */

	window.openDisburseModal = function (id) {
		var debt = debts.find(function (d) { return d.id === id; });
		if (!debt) return;

		selectedDebt = debt;
		$('disburseForm').reset();
		$('disburseDate').value = todayIso();
		$('disburseDesc').textContent = debt.direction === 'payable'
			? 'Dana pinjaman ' + formatRupiah(debt.amount) + ' masuk ke dompet Anda dari ' + debt.counterparty + '.'
			: 'Dana ' + formatRupiah(debt.amount) + ' keluar dari dompet Anda untuk dipinjamkan ke ' + debt.counterparty + '.';
		renderWalletOptions();
		if (debt.walletId) $('disburseWallet').value = debt.walletId;
		App.openModal('disburseModal');
	};

	window.closeDisburseModal = function () {
		App.closeModal('disburseModal');
		selectedDebt = null;
	};

	/* -------------------------------------------------------------- delete */

	window.openDeleteModal = function (id) {
		var debt = debts.find(function (d) { return d.id === id; });
		if (!debt) return;

		deletingId = id;
		$('deleteDesc').textContent = 'Hapus catatan ' + debt.counterparty +
			'? Transaksi yang sudah tercatat di dompet TIDAK ikut dihapus.';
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
				App.toast('Catatan dihapus.', 'success');
				deletingId = null;
				return Promise.all([load(), loadWallets()]);
			})
			.catch(function (error) {
				App.toast(error.message, 'error');
			});
	};

	/* ---------------------------------------------------------------- boot */

	document.addEventListener('DOMContentLoaded', function () {
		$('debtDirection').addEventListener('change', syncCounterpartyLabel);
		$('filterDirection').addEventListener('change', load);
		$('filterStatus').addEventListener('change', load);

		$('debtForm').addEventListener('submit', function (event) {
			event.preventDefault();
			var button = $('debtSubmit');
			button.disabled = true;

			var body = {
				direction: $('debtDirection').value,
				counterparty: $('debtCounterparty').value,
				amount: Number($('debtAmount').value),
				dueDate: $('debtDueDate').value || null,
				walletId: $('debtWallet').value || null,
				description: $('debtDescription').value
			};

			var request = editingId
				? App.api(API + '/' + encodeURIComponent(editingId), { method: 'PUT', body: body })
				: App.api(API, { method: 'POST', body: body });

			request
				.then(function () {
					App.closeModal('formModal');
					$('debtDirection').disabled = false;
					App.toast(editingId ? 'Catatan diperbarui.' : 'Catatan dibuat.', 'success');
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

		$('paymentForm').addEventListener('submit', function (event) {
			event.preventDefault();
			if (!selectedDebt) return;

			var button = event.target.querySelector('button[type="submit"]');
			button.disabled = true;

			App.api(API + '/' + encodeURIComponent(selectedDebt.id) + '/payments', {
				method: 'POST',
				body: {
					amount: Number($('paymentAmount').value),
					walletId: $('paymentWallet').value,
					date: $('paymentDate').value,
					note: $('paymentNote').value
				}
			})
				.then(function (result) {
					App.closeModal('paymentModal');
					selectedDebt = null;
					App.toast(result.debt.status === 'settled' ? 'Lunas.' : 'Pembayaran dicatat.', 'success');
					return Promise.all([load(), loadWallets()]);
				})
				.catch(function (error) {
					App.toast(error.message, 'error');
				})
				.finally(function () {
					button.disabled = false;
				});
		});

		$('disburseForm').addEventListener('submit', function (event) {
			event.preventDefault();
			if (!selectedDebt) return;

			var button = event.target.querySelector('button[type="submit"]');
			button.disabled = true;

			App.api(API + '/' + encodeURIComponent(selectedDebt.id) + '/disburse', {
				method: 'POST',
				body: {
					walletId: $('disburseWallet').value,
					date: $('disburseDate').value
				}
			})
				.then(function () {
					App.closeModal('disburseModal');
					selectedDebt = null;
					App.toast('Dana dicairkan dan saldo dompet diperbarui.', 'success');
					return Promise.all([load(), loadWallets()]);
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

		loadWallets().then(load).catch(function () {
			load();
		});
	});
})();
