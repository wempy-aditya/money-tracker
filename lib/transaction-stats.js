/**
 * One place that decides whether a transaction counts as income or spending.
 *
 * Debt movements touch a wallet (cash really did move) but are not income or an
 * expense: borrowing money does not make you richer, it swaps one liability for
 * another. Those rows are written with `excludeFromStats: true` and every
 * income/expense aggregate filters them out through this helper, so adding the
 * debt feature cannot silently inflate any existing report.
 */

'use strict';

/** True when the row should be left out of income/expense totals. */
function isStatExcluded(transaction) {
	return transaction && transaction.excludeFromStats === true;
}

module.exports = { isStatExcluded };
