/**
 * PII redaction before a prompt leaves the gateway, and safe re-insertion in the reply.
 * Detects emails (also written as "name [at] domain [dot] com"), phone numbers (+355 / +39,
 * 00-prefixed and generic international or local formats), IBANs (mod-97 checked, any case,
 * spaces or hyphens) and payment card numbers (Luhn checked, spaces, hyphens or dots).
 */

/** Placeholder types that are put back into the reply. Cards and IBANs are never re-inserted. */
const SAFE_TO_RESTORE = new Set(['EMAIL', 'PHONE']);

/** @param {string} digits */
export function luhnValid(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** @param {string} raw IBAN with or without spaces */
export function ibanValid(raw) {
  const s = raw.replace(/[ -]/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of v) rem = (rem * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
// "name [at] domain [dot] com", "name (at) domain.com", "name at domain dot com". A bare " at " only
// counts when the domain is also spelled out with " dot ", so "look at example.com" stays as it is.
const AT = String.raw`(?:\s*[\[({<]\s*at\s*[\])}>]\s*|\s+at\s+(?=[A-Za-z0-9-]+(?:\s+dot\s+[A-Za-z0-9-]+)+\b))`;
const DOT = String.raw`(?:\s*[\[({<]\s*dot\s*[\])}>]\s*|\s+dot\s+|\.)`;
const EMAIL_SPELLED = new RegExp(String.raw`\b[A-Za-z0-9_%+-]+(?:${DOT}[A-Za-z0-9_%+-]+)*${AT}[A-Za-z0-9-]+(?:${DOT}[A-Za-z0-9-]+)*${DOT}[A-Za-z]{2,}\b`, 'gi');
// Groups of four, any case, spaced, hyphenated or run together. A group of only lowercase letters is a
// word, not part of an IBAN, so "... 8741 thanks" stops before "thanks".
const IBAN = /\b[A-Za-z]{2}\d{2}(?:[ -]?(?![a-z]{4})[A-Za-z0-9]{4}){2,7}(?:[ -]?(?![a-z]{1,3}\b)[A-Za-z0-9]{1,3})?\b/g;
const CARD = /(?<![\d+.])(?:\d[ .-]?){12,18}\d(?![\d.]\d)/g;
const PHONE_INTL = /(?<![\w+])(?:\+|00(?=[1-9]))\d{1,3}(?:[ .-]?\(?\d{2,4}\)?){2,4}(?!\d)/g;
const PHONE_LOCAL = /(?<![\w+])(?:0\d{1,3}[ .-]\d{3}[ .-]?\d{3,4}|3\d{2}[ .-]\d{3}[ .-]\d{4}|\(0[1-9]\d{0,3}\)[ .-]?\d{3,4}[ .-]?\d{3,4}|0[1-9]\d{1,3} \d{3,4} \d{4}|06[6-9]\d{7})(?!\d)/g;

const DETECTORS = [
  { type: 'IBAN', re: IBAN, valid: (m) => ibanValid(m) },
  { type: 'EMAIL', re: EMAIL, valid: () => true },
  { type: 'EMAIL', re: EMAIL_SPELLED, valid: () => true },
  { type: 'CARD', re: CARD, valid: (m) => luhnValid(m.replace(/[ .-]/g, '')) },
  { type: 'PHONE', re: PHONE_INTL, valid: (m) => { const n = m.replace(/\D/g, '').length; return n >= 8 && n <= 15; } },
  { type: 'PHONE', re: PHONE_LOCAL, valid: () => true },
];

/**
 * A redactor keeps one placeholder map for a whole request (all messages), so the same
 * value always gets the same placeholder and the reply can be restored.
 */
export function createRedactor() {
  /** @type {Map<string, string>} placeholder -> original */
  const map = new Map();
  /** @type {Map<string, string>} type + original -> placeholder */
  const known = new Map();
  const counts = { email: 0, phone: 0, iban: 0, card: 0 };
  const perType = {};

  return {
    counts,
    map,
    /** @param {string} text @returns {string} text with PII replaced by placeholders like [EMAIL_1] */
    apply(text) {
      let out = text;
      for (const { type, re, valid } of DETECTORS) {
        out = out.replace(re, (match) => {
          if (!valid(match)) return match;
          const key = `${type}|${match}`;
          let ph = known.get(key);
          if (!ph) {
            perType[type] = (perType[type] ?? 0) + 1;
            ph = `[${type}_${perType[type]}]`;
            known.set(key, ph);
            map.set(ph, match);
            counts[type.toLowerCase()]++;
          }
          return ph;
        });
      }
      return out;
    },
  };
}

/**
 * Put emails and phone numbers back into a reply. Placeholders for cards and IBANs stay as they are.
 * @param {string} text
 * @param {Map<string, string>} map
 */
export function restore(text, map) {
  return text.replace(/\[([A-Z]+)_\d+\]/g, (ph, type) => (SAFE_TO_RESTORE.has(type) && map.has(ph) ? map.get(ph) : ph));
}

/** Number of PII items found in a text, without keeping them. */
export function countPii(text) {
  const r = createRedactor();
  r.apply(text);
  return r.counts.email + r.counts.phone + r.counts.iban + r.counts.card;
}
