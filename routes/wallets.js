const express = require('express');
const router = express.Router();
const { firestore } = require('../db/firestore');
const { checkText, checkNumber } = require('../lib/validate');

const db = firestore();
const walletsCollection = db.collection('wallets');
const transfersCollection = db.collection('transfers');

// Every wallet document carries the owner's userId. Previously this route
// returned every wallet in the database regardless of owner (NOTES.md bug #3),
// and accepted a userId from the request body, which any caller could forge
// (bug #4). The owner now comes from the session only.
const ownerOf = (req) => req.auth.userId;

/**
 * What a wallet can be for.
 *
 * The stored value is the key, not the label, so a label can be reworded later
 * without stranding every wallet already tagged with the old text. The same
 * table is exposed to the browser as App.WALLET_KINDS; if the two ever disagree,
 * the test that reads both fails rather than a user meeting an icon they cannot
 * click.
 *
 * Anything outside this list is rejected on write rather than quietly stored:
 * a wallet whose kind nothing recognises would render as a blank tag and sort
 * nowhere.
 */
const WALLET_KINDS = ['bank', 'ewallet', 'cash', 'savings', 'investment', 'credit', 'other'];
const DEFAULT_KIND = 'other';

/** The field is optional; omitting it means "other", never an error. */
function readKind(body, fallback) {
  const kind = body.kind === undefined || body.kind === null || body.kind === ''
    ? (fallback === undefined ? DEFAULT_KIND : fallback)
    : String(body.kind);

  if (!WALLET_KINDS.includes(kind)) return { error: `Jenis dompet tidak dikenal: ${kind}` };
  return { kind };
}

/**
 * Everything that still points at a wallet, counted per collection.
 *
 * A wallet is not a leaf: transactions, recurring rules, goals and the transfer
 * log all reference it by id. Deleting one while those rows exist leaves them
 * dangling, and the routes that need the wallet (delete/edit a transaction,
 * run a rule) then fail with "not found" forever.
 */
async function countWalletReferences(userId, walletId) {
  const countWhere = async (collection, filters) => {
    const snapshot = await db.collection(collection).where('userId', '==', userId).get();
    return snapshot.docs.filter((doc) =>
      filters.some((field) => doc.data()[field] === walletId)
    ).length;
  };

  const [transactions, recurring, goals, transfers] = await Promise.all([
    countWhere('transactions', ['walletId']),
    countWhere('recurring', ['walletId']),
    countWhere('goals', ['walletId']),
    countWhere('transfers', ['fromWalletId', 'toWalletId']),
  ]);

  return {
    transactions,
    recurring,
    goals,
    transfers,
    total: transactions + recurring + goals + transfers,
  };
}

// 🔹 Tambah dompet baru
router.post('/', async (req, res) => {
  try {
    const { name } = req.body;

    // `name` and `balance` used to be stored verbatim: an empty name produced an
    // unlabelled card, and `balance: "abc"` was accepted until the first
    // arithmetic turned it into NaN (which JSON then reported as null).
    const nameError = checkText(name, { field: 'Nama dompet', max: 120 });
    if (nameError) return res.status(400).json({ error: nameError });

    const balanceError = checkNumber(req.body.balance, { field: 'Saldo' });
    if (balanceError) return res.status(400).json({ error: balanceError });
    const balance = Number(req.body.balance);

    // `frozen` used to be dropped on create, forcing a follow-up PUT just to
    // set it (NOTES.md bug #7). It is accepted here now, still defaulting to 0.
    const frozen = req.body.frozen === undefined || req.body.frozen === ''
      ? 0
      : Number(req.body.frozen);

    if (!Number.isFinite(frozen) || frozen < 0) {
      return res.status(400).json({ error: 'Dana beku harus nol atau lebih' });
    }
    if (frozen > balance) {
      return res.status(400).json({ error: 'Dana beku tidak boleh melebihi saldo' });
    }

    const parsedKind = readKind(req.body);
    if (parsedKind.error) {
      return res.status(400).json({ error: parsedKind.error });
    }

    const userId = ownerOf(req);
    const docRef = await walletsCollection.add({
      userId, name: String(name).trim(), balance, frozen, kind: parsedKind.kind
    });
    res.status(201).json({
      id: docRef.id, userId, name: String(name).trim(), balance, frozen, kind: parsedKind.kind
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔹 Ambil semua dompet milik user yang sedang login
router.get('/', async (req, res) => {
  try {
    const snapshot = await walletsCollection.where('userId', '==', ownerOf(req)).get();
    const wallets = snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        ...data,
        id: doc.id,
        // A wallet created before kinds existed has no `kind` at all. Sending it
        // through the default here means the browser never has to second-guess
        // whether the field is missing or empty.
        kind: data.kind || DEFAULT_KIND
      };
    });
    res.status(200).json(wallets);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔹 Edit dompet
router.put('/:id', async (req, res) => {
  try {
    const { name, balance, frozen } = req.body;
    const userId = ownerOf(req);
    const walletRef = walletsCollection.doc(req.params.id);
    const existing = await walletRef.get();

    // Ownership check on every write, not just on read.
    if (!existing.exists || existing.data().userId !== userId) {
      return res.status(404).json({ error: 'Dompet tidak ditemukan' });
    }

    const current = existing.data();
    const update = {};

    if (name !== undefined) {
      const nameError = checkText(name, { field: 'Nama dompet', max: 120 });
      if (nameError) return res.status(400).json({ error: nameError });
      update.name = String(name).trim();
    }

    // Same numeric guard as create: a partial PUT must not be able to reintroduce
    // the unvalidated value that POST now refuses.
    if (balance !== undefined) {
      const balanceError = checkNumber(balance, { field: 'Saldo' });
      if (balanceError) return res.status(400).json({ error: balanceError });
      update.balance = Number(balance);
    }
    if (frozen !== undefined) {
      const frozenError = checkNumber(frozen, { field: 'Dana beku' });
      if (frozenError) return res.status(400).json({ error: frozenError });
      update.frozen = Number(frozen);
    }

    // Checked against the merged result, so raising one field alone cannot leave
    // the pair inconsistent (`frozen` above `balance`).
    const nextBalance = update.balance !== undefined ? update.balance : current.balance;
    const nextFrozen = update.frozen !== undefined ? update.frozen : current.frozen;
    if (Number(nextFrozen) > Number(nextBalance)) {
      return res.status(400).json({ error: 'Dana beku tidak boleh melebihi saldo' });
    }

    if (req.body.kind !== undefined) {
      const parsedKind = readKind(req.body, current.kind);
      if (parsedKind.error) {
        return res.status(400).json({ error: parsedKind.error });
      }
      update.kind = parsedKind.kind;
    }

    await walletRef.update(update);
    res.status(200).json({ message: 'Dompet diperbarui' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔹 Hapus dompet
//
// Refused while anything still points at it. Deleting a referenced wallet used
// to leave its transactions behind with a walletId that no longer resolved:
// `DELETE /api/transactions/:id` then answered 404 "Wallet tidak ditemukan",
// which locked the user out of their own data permanently with no way back from
// the UI. Refusing up front is recoverable; an orphaned ledger is not.
router.delete('/:id', async (req, res) => {
  try {
    const walletRef = walletsCollection.doc(req.params.id);
    const existing = await walletRef.get();

    if (!existing.exists || existing.data().userId !== ownerOf(req)) {
      return res.status(404).json({ error: 'Dompet tidak ditemukan' });
    }

    const references = await countWalletReferences(ownerOf(req), req.params.id);
    if (references.total > 0) {
      return res.status(409).json({
        error:
          `Dompet masih dipakai: ${references.transactions} transaksi, ` +
          `${references.recurring} aturan berulang, ${references.goals} target, ` +
          `${references.transfers} transfer. Pindahkan atau hapus dulu.`,
        references,
      });
    }

    await walletRef.delete();
    res.status(200).json({ message: 'Dompet dihapus' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔹 Transfer saldo antar dompet
router.post('/transfer', async (req, res) => {
  try {
    const { fromWalletId, toWalletId, amount } = req.body;
    const userId = ownerOf(req);

    if (fromWalletId === toWalletId) {
      return res.status(400).json({ error: 'Dompet asal dan tujuan harus berbeda' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Jumlah harus lebih besar dari nol' });
    }

    // The two balance updates used to run as separate writes, so a failure
    // between them left money missing (NOTES.md bug #5). Wrapping them in one
    // SQLite transaction makes the pair all-or-nothing.
    const result = await db.runTransaction(async () => {
      const fromWalletRef = walletsCollection.doc(fromWalletId);
      const toWalletRef = walletsCollection.doc(toWalletId);

      const fromWallet = (await fromWalletRef.get()).data();
      const toWallet = (await toWalletRef.get()).data();

      if (!fromWallet || !toWallet || fromWallet.userId !== userId || toWallet.userId !== userId) {
        return { status: 404, error: 'Dompet tidak ditemukan' };
      }

      if (fromWallet.balance - fromWallet.frozen < amount) {
        return { status: 400, error: 'Saldo tidak mencukupi' };
      }

      await fromWalletRef.update({ balance: fromWallet.balance - amount });
      await toWalletRef.update({ balance: toWallet.balance + amount });

      // The audit record shares the transfer's transaction, so a history entry can
      // never exist without the balances having moved, or vice versa.
      await transfersCollection.add({
        userId,
        fromWalletId,
        toWalletId,
        fromWalletName: fromWallet.name,
        toWalletName: toWallet.name,
        amount,
        createdAt: new Date().toISOString(),
      });

      return { status: 200, message: 'Transfer successful' };
    });

    res.status(result.status).json(result.status === 200 ? { message: result.message } : { error: result.error });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔹 Riwayat transfer
router.get('/transfers', async (req, res) => {
  try {
    const userId = ownerOf(req);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const snapshot = await transfersCollection.where('userId', '==', userId).get();
    const transfers = snapshot.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      // Newest first, which is the only order a transfer log is read in.
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit);

    res.status(200).json(transfers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;