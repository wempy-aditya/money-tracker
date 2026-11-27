/**
 * Shared input validation helpers.
 *
 * These exist because a shape-only regex is not a validation: `\d{4}-\d{2}-\d{2}`
 * happily accepts 9999-99-99, and a wallet balance of "abc" survives until the
 * first arithmetic turns it into NaN. Every route that accepts these values uses
 * the same check so the rules cannot drift apart.
 */

'use strict';

/**
 * True only for a date that actually exists on the calendar.
 *
 * A regex alone is not enough: 2026-02-30 and 2026-13-45 both match the shape.
 * The date is rebuilt from its parts and compared back, which rejects overflow
 * (Feb 30 rolling into March) instead of silently normalising it.
 */
function isRealDate(value) {
	if (typeof value !== 'string') return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;

	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);

	if (month < 1 || month > 12) return false;
	if (day < 1 || day > 31) return false;
	if (year < 1900 || year > 2999) return false;

	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	);
}

/** Today as YYYY-MM-DD, used to compare a target date against "now". */
function todayIso() {
	return new Date().toISOString().slice(0, 10);
}

/**
 * A required, non-empty, length-capped label.
 * Returns an error string or null.
 */
function checkText(value, { field, max = 120, required = true } = {}) {
	if (value === undefined || value === null) {
		return required ? `${field} wajib diisi` : null;
	}
	if (typeof value !== 'string') return `${field} harus berupa teks`;

	const text = value.trim();
	if (required && text === '') return `${field} wajib diisi`;
	if (text.length > max) return `${field} maksimal ${max} karakter`;
	return null;
}

/**
 * A required number that is finite and within [min, max].
 * Returns an error string or null. Mirrors what `Number(value)` would accept, so
 * a numeric string from a form is fine while "abc" is not.
 */
function checkNumber(value, { field, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
	if (value === undefined || value === null || value === '') {
		return `${field} wajib diisi`;
	}
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return `${field} harus berupa angka`;
	if (parsed < min) return `${field} minimal ${min}`;
	if (parsed > max) return `${field} maksimal ${max}`;
	return null;
}

module.exports = { isRealDate, todayIso, checkText, checkNumber };
