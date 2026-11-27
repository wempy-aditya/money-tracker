/**
 * Debts and receivables.
 *
 * One collection, one `direction` field: `payable` is money the user owes
 * (utang), `receivable` is money owed to the user (piutang). Keeping them in one
 * place means a single list, a single summary and one set of rules; splitting
 * them into two collections would double every query for no benefit.
 *
 * How it stays integrated with the rest of the ledger
 * ---------------------------------------------------
 * A debt is a *promise*, not a balance change. Creating "I owe Budi 500.000"
 * must not move any wallet: no money has moved yet. Money moves only when the
 * user records something:
 *
 *   - Borrowing cash:    POST /:id/disburse   -> income into a wallet
 *   - Repaying a payable: POST /:id/payments  -> expense from a wallet
 *   - Lending cash:      POST /:id/disburse   -> expense from a wallet
 *   - Collecting a receivable: POST /:id/payments -> income into a wallet
 *
 * Those movements are written through `recordTransaction`, so the wallet balance
 * is updated by the same code path as a typed transaction, and they are flagged
 * `excludeFromStats` because borrowing is not income and repaying a debt is not
 * spending — the money was already accounted for when the debt was created.
 * Without that flag every loan would inflate both sides of the monthly report.
 */

'use strict';

const express = require('express');
const router = express.Router();
const { firestore } = require('../db/firestore');
const { recordTransaction } = require('../db/transactions');
const { isRealDate } = require('../lib/validate');

const db = firestore();
const debtsCollection = db.collection('debts');
const walletsCollection = db.collection('wallets');

const ownerOf = (req) => req.auth.userId;

const DIRECTIONS = ['payable', 'receivable'];
const STATUSES = ['open', 'settled'];

const DIRECTION_LABEL = {
  payable: 'Utang',
  receivable: 'Piutang',
};

/** A required non-empty string, capped so one field cannot bloat the document. */
function readText(value, field, max = 120) {
  if (typeof value !== 'string' || value.trim() === '') {
    return { error: `${field} wajib diisi` };
  }
  const text = value.trim();
  if (text.length > max) return { error: `${field} maksimal ${max} karakter` };
  return { value: text };
}

function readAmount(value, field, { min = 1 } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return { error: `${field} harus berupa angka` };
  if (parsed < min) return { error: `${field} minimal ${min}` };
  return { value: parsed };
}

/** Paid total, summed from the stored payments rather than kept as a counter. */
function totalPaid(debts) {
  if (!Array.isArray(debts)) return 0;
  return debts.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
}

/**
 * The public shape of a debt, with the derived fields the UI needs.
 * `remaining` is never stored: it is always principal minus payments, so it
 * cannot drift out of date the way a counter would.
 */
function present(doc) {
  const data = doc.data();
  const amount = Number(data.amount) || 0;
  const paid = totalPaid(data.payments);
  const remaining = Math.max(0, amount - paid);

  return {
    id: doc.id,
    direction: data.direction,
    directionLabel: DIRECTION_LABEL[data.direction] || data.direction,
    counterparty: data.counterparty,
    amount,
    paid,
    remaining,
    status: data.status || (remaining === 0 ? 'settled' : 'open'),
    disbursed: data.disbursed === true,
    disbursedAt: data.disbursedAt || null,
    dueDate: data.dueDate || null,
    description: data.description || '',
    walletId: data.walletId || null,
    payments: data.payments || [],
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null,
  };
}

/** Loads one debt and asserts ownership. Returns null when it is not the user's. */
async function ownedDebt(userId, id) {
  const ref = debtsCollection.doc(id);
  const doc = await ref.get();
  if (!doc.exists || doc.data().userId !== userId) return null;
  return { ref, doc };
}

/**
 * A wallet that belongs to this user, or null.
 * Debt movements are optional: a debt can be tracked without linking a wallet
 * (someone might not want the cash flow in their balances at all).
 */
async function ownedWallet(userId, walletId) {
  if (!walletId) return null;
  const doc = await walletsCollection.doc(walletId).get();
  if (!doc.exists || doc.data().userId !== userId) return null;
  return doc;
}

/* ------------------------------------------------------------------- list */

router.get('/', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const snapshot = await debtsCollection.where('userId', '==', userId).get();

    const debts = snapshot.docs
      .map(present)
      // Open first, then the nearest due date, then the largest remaining. That
      // is the order someone actually looks at this list: whats still owed.
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
        const aDue = a.dueDate || '9999-12-31';
        const bDue = b.dueDate || '9999-12-31';
        if (aDue !== bDue) return aDue.localeCompare(bDue);
        return b.remaining - a.remaining;
      });

    const filter = req.query.direction;
    const status = req.query.status;
    const filtered = debts.filter(
      (d) => (!filter || d.direction === filter) && (!status || d.status === status)
    );

    res.status(200).json({ debts: filtered, summary: summarize(debts, new Date()) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Totals for the whole set, ignoring the list filter.
 *
 * `netWorthDelta` is what the summary is for: receivables are money that will
 * come in, payables are money that will go out, and the difference is the honest
 * answer to "how much richer or poorer am I if everything settles today".
 */
function summarize(debts, now) {
  const today = now.toISOString().slice(0, 10);
  const open = debts.filter((d) => d.status === 'open');

  const sum = (dir) =>
    open.filter((d) => d.direction === dir).reduce((total, d) => total + d.remaining, 0);

  const overdue = open.filter((d) => d.dueDate && d.dueDate < today);

  return {
    payable: sum('payable'),
    receivable: sum('receivable'),
    netWorthDelta: sum('receivable') - sum('payable'),
    openCount: open.length,
    settledCount: debts.length - open.length,
    overdueCount: overdue.length,
    overdueAmount: overdue.reduce((total, d) => total + d.remaining, 0),
  };
}

/* ----------------------------------------------------------------- create */

router.post('/', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const { direction, counterparty, amount, dueDate, description, walletId } = req.body || {};

    if (!DIRECTIONS.includes(direction)) {
      return res.status(400).json({ error: 'Jenis harus payable (utang) atau receivable (piutang)' });
    }

    const party = readText(counterparty, direction === 'payable' ? 'Nama pemberi utang' : 'Nama peminjam');
    if (party.error) return res.status(400).json({ error: party.error });

    const amountResult = readAmount(amount, 'Nominal');
    if (amountResult.error) return res.status(400).json({ error: amountResult.error });

    if (dueDate !== undefined && dueDate !== null && dueDate !== '') {
      if (!isRealDate(String(dueDate))) {
        return res.status(400).json({ error: 'Jatuh tempo tidak valid, gunakan YYYY-MM-DD yang benar' });
      }
    }

    if (walletId) {
      const wallet = await ownedWallet(userId, walletId);
      if (!wallet) return res.status(404).json({ error: 'Dompet tidak ditemukan' });
    }

    const now = new Date().toISOString();
    const ref = await debtsCollection.add({
      userId,
      direction,
      counterparty: party.value,
      amount: amountResult.value,
      dueDate: dueDate || null,
      description: description ? String(description).trim().slice(0, 300) : '',
      walletId: walletId || null,
      payments: [],
      status: 'open',
      createdAt: now,
      updatedAt: now,
    });

    res.status(201).json(present(await debtsCollection.doc(ref.id).get()));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ----------------------------------------------------------------- update */

router.put('/:id', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const found = await ownedDebt(userId, req.params.id);
    if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

    const current = found.doc.data();
    const patch = {};

    if (req.body.counterparty !== undefined) {
      const party = readText(req.body.counterparty, 'Nama');
      if (party.error) return res.status(400).json({ error: party.error });
      patch.counterparty = party.value;
    }

    if (req.body.amount !== undefined) {
      const amountResult = readAmount(req.body.amount, 'Nominal');
      if (amountResult.error) return res.status(400).json({ error: amountResult.error });
      // Lowering the principal below what was already paid would make the
      // remaining balance negative, so it is refused rather than clamped.
      if (amountResult.value < totalPaid(current.payments)) {
        return res.status(400).json({
          error: 'Nominal tidak boleh lebih kecil dari total yang sudah dibayar',
        });
      }
      patch.amount = amountResult.value;
    }

    if (req.body.dueDate !== undefined) {
      if (req.body.dueDate && !isRealDate(String(req.body.dueDate))) {
        return res.status(400).json({ error: 'Jatuh tempo tidak valid, gunakan YYYY-MM-DD yang benar' });
      }
      patch.dueDate = req.body.dueDate || null;
    }

    if (req.body.description !== undefined) {
      patch.description = String(req.body.description || '').trim().slice(0, 300);
    }

    if (req.body.walletId !== undefined) {
      if (req.body.walletId) {
        const wallet = await ownedWallet(userId, req.body.walletId);
        if (!wallet) return res.status(404).json({ error: 'Dompet tidak ditemukan' });
      }
      patch.walletId = req.body.walletId || null;
    }

    patch.updatedAt = new Date().toISOString();

    // Status follows the money unless it was set explicitly.
    if (patch.amount !== undefined) {
      const paid = totalPaid(current.payments);
      patch.status = patch.amount <= paid ? 'settled' : 'open';
    }

    await found.ref.update(patch);
    res.status(200).json(present(await found.ref.get()));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ----------------------------------------------------------------- delete */

router.delete('/:id', async (req, res) => {
  try {
    const found = await ownedDebt(ownerOf(req), req.params.id);
    if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

    // Deleting a debt does not touch the transactions it produced. Those are
    // real cash movements with their own history; silently reversing them would
    // change past balances that the user may already have reconciled.
    await found.ref.delete();
    res.status(200).json({ message: 'Catatan dihapus' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ------------------------------------------------------------ disburse */

/**
 * The moment the money actually changes hands for the first time.
 *
 * Payable  (I owe someone): I receive the loan -> income into my wallet.
 * Receivable (someone owes me): I hand over the loan -> expense from my wallet.
 *
 * Separate from payments because these are two different events: getting the
 * loan and paying it back. Collapsing them would make it impossible to represent
 * "I borrowed but have not repaid anything yet".
 */
router.post('/:id/disburse', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const found = await ownedDebt(userId, req.params.id);
    if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

    const debt = found.doc.data();
    if (debt.disbursed) {
      return res.status(409).json({ error: 'Dana untuk catatan ini sudah dicairkan' });
    }

    const walletId = req.body.walletId || debt.walletId;
    const wallet = await ownedWallet(userId, walletId);
    if (!wallet) return res.status(400).json({ error: 'Pilih dompet untuk mencatat perpindahan dana' });

    const date = req.body.date || new Date().toISOString().slice(0, 10);
    if (!isRealDate(String(date))) {
      return res.status(400).json({ error: 'Tanggal tidak valid, gunakan YYYY-MM-DD yang benar' });
    }

    // Borrowing brings money in; lending sends money out.
    const type = debt.direction === 'payable' ? 'income' : 'expense';
    const label = DIRECTION_LABEL[debt.direction];

    const transaction = await recordTransaction(userId, {
      date,
      amount: Number(debt.amount),
      type,
      category: label,
      subcategory: debt.counterparty,
      walletId,
      description: `${label} - ${debt.counterparty}`,
      excludeFromStats: true,
    });

    await found.ref.update({
      disbursed: true,
      disbursedAt: new Date().toISOString(),
      walletId,
      disbursedTransactionId: transaction.id,
      updatedAt: new Date().toISOString(),
    });

    res.status(201).json({ debt: present(await found.ref.get()), transaction });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

/* -------------------------------------------------------------- payments */

/**
 * Records a repayment.
 *
 * For a payable this is me giving money back (expense from my wallet).
 * For a receivable this is me being paid (income into my wallet).
 *
 * The payment is appended to the debt AND written to the ledger in the same
 * request, so the remaining balance and the wallet can never disagree about
 * whether the money moved.
 */
router.post('/:id/payments', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const found = await ownedDebt(userId, req.params.id);
    if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

    const debt = found.doc.data();
    const paid = totalPaid(debt.payments);
    const remaining = Math.max(0, Number(debt.amount) - paid);

    if (remaining === 0) {
      return res.status(409).json({ error: 'Catatan ini sudah lunas' });
    }

    const amountResult = readAmount(req.body.amount, 'Jumlah pembayaran');
    if (amountResult.error) return res.status(400).json({ error: amountResult.error });
    if (amountResult.value > remaining) {
      return res.status(400).json({
        error: `Jumlah melebihi sisa ${remaining}`,
        remaining,
      });
    }

    const date = req.body.date || new Date().toISOString().slice(0, 10);
    if (!isRealDate(String(date))) {
      return res.status(400).json({ error: 'Tanggal tidak valid, gunakan YYYY-MM-DD yang benar' });
    }

    const walletId = req.body.walletId || debt.walletId;
    const wallet = await ownedWallet(userId, walletId);
    if (!wallet) return res.status(400).json({ error: 'Pilih dompet untuk mencatat perpindahan dana' });

    // Paying a debt sends money out; being paid brings it in.
    const type = debt.direction === 'payable' ? 'expense' : 'income';
    const label = DIRECTION_LABEL[debt.direction];

    const transaction = await recordTransaction(userId, {
      date,
      amount: amountResult.value,
      type,
      category: label,
      subcategory: debt.counterparty,
      walletId,
      description: `${label} - ${debt.counterparty}`,
      excludeFromStats: true,
    });

    const payments = [
      ...(debt.payments || []),
      {
        amount: amountResult.value,
        date,
        walletId,
        transactionId: transaction.id,
        note: req.body.note ? String(req.body.note).trim().slice(0, 200) : '',
        createdAt: new Date().toISOString(),
      },
    ];

    const settled = totalPaid(payments) >= Number(debt.amount);

    await found.ref.update({
      payments,
      status: settled ? 'settled' : 'open',
      updatedAt: new Date().toISOString(),
    });

    res.status(201).json({ debt: present(await found.ref.get()), transaction });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

/**
 * Removes one payment. The ledger row it produced is deleted too, so the wallet
 * goes back to what it was — undoing a payment is a correction, not a new event.
 */
router.delete('/:id/payments/:index', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const found = await ownedDebt(userId, req.params.id);
    if (!found) return res.status(404).json({ error: 'Catatan tidak ditemukan' });

    const debt = found.doc.data();
    const payments = Array.isArray(debt.payments) ? [...debt.payments] : [];
    const index = Number(req.params.index);

    if (!Number.isInteger(index) || index < 0 || index >= payments.length) {
      return res.status(404).json({ error: 'Pembayaran tidak ditemukan' });
    }

    const [removed] = payments.splice(index, 1);

    if (removed.transactionId) {
      const trxRef = db.collection('transactions').doc(removed.transactionId);
      const trxDoc = await trxRef.get();
      if (trxDoc.exists && trxDoc.data().userId === userId) {
        const trx = trxDoc.data();
        const walletDoc = await walletsCollection.doc(trx.walletId).get();
        if (walletDoc.exists && walletDoc.data().userId === userId) {
          // Reverse the direction that was applied when the payment was made.
          const balance = Number(walletDoc.data().balance) || 0;
          const reverted = trx.type === 'income' ? balance - trx.amount : balance + trx.amount;
          await walletsCollection.doc(trx.walletId).update({ balance: reverted });
        }
        await trxRef.delete();
      }
    }

    await found.ref.update({
      payments,
      status: totalPaid(payments) >= Number(debt.amount) ? 'settled' : 'open',
      updatedAt: new Date().toISOString(),
    });

    res.status(200).json({ debt: present(await found.ref.get()) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
