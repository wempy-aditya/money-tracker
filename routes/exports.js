const express = require('express');
const router = express.Router();
const { firestore } = require('../db/firestore');

const db = firestore();

const { Parser } = require('json2csv');
const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');
const os = require('os');

const transactionsCollection = db.collection('transactions');
const budgetCollection = db.collection('budgets');

const ownerOf = (req) => req.auth.userId;

// Bug #1 fixed. These two routes declared an '/export/...' path while the router
// is mounted at '/export', making the reachable URL '/export/export/...'. The
// frontend called '/export/...' and therefore always got a 404, so exports had
// never worked. The redundant prefix is dropped here.
/**
 * Neutralises spreadsheet formula injection.
 *
 * A description of `=cmd|'/c calc'!A1` was exported verbatim, so opening the CSV
 * in Excel executed it as a formula. Prefixing a quote keeps the text readable
 * while making the cell inert — the same rule Excel itself applies to text it
 * wants treated literally.
 */
function safeCell(value) {
  if (typeof value !== 'string') return value;
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/** Every string field of an export row, made inert. */
function sanitizeRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) out[key] = safeCell(value);
  return out;
}

router.get('/:userId/:month/:format', async (req, res) => {
  try {
    const { month, format } = req.params;
    const userId = ownerOf(req);

    if (req.params.userId !== userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Ambil data transaksi berdasarkan userId dan bulan
    const transactionsSnapshot = await transactionsCollection
      .where('userId', '==', userId)
      .where('date', '>=', `${month}-01`)
      .where('date', '<=', `${month}-31`)
      .get();

    let transactions = [];
    transactionsSnapshot.forEach(doc => {
      transactions.push(sanitizeRow(doc.data()));
    });

    if (transactions.length === 0) {
      return res.status(404).json({ error: 'Tidak ada transaksi pada bulan tersebut' });
    }

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename=transactions_${month}.json`);
      return res.json(transactions);
    }

    if (format === 'csv') {
      const fields = ['date', 'type', 'amount', 'category', 'subcategory', 'wallet', 'description'];
      const parser = new Parser({ fields });
      const csv = parser.parse(transactions);

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=transactions_${month}.csv`);
      return res.send(csv);
    }

    if (format === 'xlsx') {
      const workbook = XLSX.utils.book_new();
      const worksheet = XLSX.utils.json_to_sheet(transactions);
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Transactions');

      // Written to a temp dir, not __dirname: the export used to drop a file into
      // the source tree and two simultaneous exports of the same month collided
      // on one filename.
      const filePath = path.join(
        os.tmpdir(),
        `transactions_${userId}_${month}_${process.pid}_${Date.now()}.xlsx`
      );
      XLSX.writeFile(workbook, filePath);

      res.download(filePath, `transactions_${month}.xlsx`, (err) => {
        if (err) {
          console.error("Error sending file:", err);
        }
        try {
          fs.unlinkSync(filePath);
        } catch { /* already gone */ }
      });

      return;
    }

    return res.status(400).json({ error: "Format ekspor tidak dikenal. Gunakan json, csv, atau xlsx." });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Endpoint untuk ekspor data anggaran
router.get('/budget/:userId/:month/:format', async (req, res) => {
  try {
    const { month, format } = req.params;
    const userId = ownerOf(req);

    if (req.params.userId !== userId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Ambil data anggaran berdasarkan userId dan bulan
    const budgetSnapshot = await budgetCollection
      .where('userId', '==', userId)
      .where('month', '==', month)
      .get();

    let budgetData = null;
    budgetSnapshot.forEach(doc => {
      budgetData = {
        id: doc.id,
        ...doc.data()
      };
    });

    if (!budgetData) {
      return res.status(404).json({ error: "Tidak ada anggaran pada bulan tersebut" });
    }

    // Transformasi data anggaran untuk ekspor
    let exportData = [];
    
    // Flatten kategori dan subkategori untuk ekspor
    if (budgetData.categories && budgetData.categories.length > 0) {
      budgetData.categories.forEach(category => {
        if (category.subcategories && category.subcategories.length > 0) {
          category.subcategories.forEach(subcategory => {
            exportData.push({
              category: category.name,
              categoryTotal: category.total,
              subcategory: subcategory.name,
              amount: subcategory.amount,
              month: budgetData.month,
              userId: budgetData.userId
            });
          });
        } else {
          exportData.push({
            category: category.name,
            categoryTotal: category.total,
            subcategory: '',
            amount: 0,
            month: budgetData.month,
            userId: budgetData.userId
          });
        }
      });
    }

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename=budget_${month}.json`);
      return res.json(exportData);
    }

    if (format === 'csv') {
      const fields = ['category', 'categoryTotal', 'subcategory', 'amount', 'month', 'userId'];
      const parser = new Parser({ fields });
      const csv = parser.parse(exportData);

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=budget_${month}.csv`);
      return res.send(csv);
    }

    if (format === 'xlsx') {
      const workbook = XLSX.utils.book_new();
      const worksheet = XLSX.utils.json_to_sheet(exportData);
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Budget');

      const filePath = path.join(
        os.tmpdir(),
        `budget_${userId}_${month}_${process.pid}_${Date.now()}.xlsx`
      );
      XLSX.writeFile(workbook, filePath);

      res.download(filePath, `budget_${month}.xlsx`, (err) => {
        if (err) {
          console.error("Error sending file:", err);
        }
        try {
          fs.unlinkSync(filePath);
        } catch { /* already gone */ }
      });

      return;
    }

    return res.status(400).json({ error: "Format ekspor tidak dikenal. Gunakan json, csv, atau xlsx." });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;