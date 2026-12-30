import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor, restore, luhnValid, ibanValid } from '../src/redact.js';
import { mulberry32 } from '../src/rng.js';

const redact = (text) => { const r = createRedactor(); return { out: r.apply(text), r }; };

test('an email address is replaced and counted', () => {
  const { out, r } = redact('Write to elira.hoxha@example.com about the invoice.');
  assert.equal(out, 'Write to [EMAIL_1] about the invoice.');
  assert.equal(r.counts.email, 1);
});

test('Albanian +355 and Italian +39 phone numbers are redacted', () => {
  const { out, r } = redact('Call +355 69 555 0142 or +39 345 555 0187, or 069 555 0310 locally.');
  assert.doesNotMatch(out, /555/);
  assert.equal(r.counts.phone, 3);
});

test('a card number that passes the Luhn check is redacted, with or without spaces', () => {
  assert.equal(redact('card 4111 1111 1111 1111 ok').r.counts.card, 1);
  assert.equal(redact('card 4111111111111111 ok').r.counts.card, 1);
  assert.equal(redact('amex 3782 822463 10005 ok').r.counts.card, 1);
});

test('a card number that fails the Luhn check is not redacted', () => {
  const { out, r } = redact('reference 4111 1111 1111 1112 for the pallet');
  assert.equal(r.counts.card, 0);
  assert.match(out, /4111 1111 1111 1112/);
});

test('an IBAN is redacted only when its checksum is valid', () => {
  assert.equal(redact('IBAN AL47 2121 1009 0000 0002 3569 8741 thanks').r.counts.iban, 1);
  assert.equal(redact('IBAN IT60 X054 2811 1010 0000 0123 456 thanks').r.counts.iban, 1);
  assert.equal(redact('IBAN AL48 2121 1009 0000 0002 3569 8741 thanks').r.counts.iban, 0);
  assert.ok(ibanValid('AL47212110090000000235698741'));
});

test('order numbers, container ids and dates are never read as PII', () => {
  const { out, r } = redact('Order VF-482913 and container VELU4821733 arrive 2026-11-19, 18 pallets, EUR 1250.');
  assert.equal(out, 'Order VF-482913 and container VELU4821733 arrive 2026-11-19, 18 pallets, EUR 1250.');
  assert.deepEqual(r.counts, { email: 0, phone: 0, iban: 0, card: 0 });
});

test('the reply gets emails and phones back but never cards or IBANs', () => {
  const r = createRedactor();
  r.apply('Mail a@example.com, call +355 69 555 0142, card 4111 1111 1111 1111, IBAN AL47 2121 1009 0000 0002 3569 8741');
  const reply = 'Contact [EMAIL_1] or [PHONE_1]. Never store [CARD_1] or [IBAN_1].';
  assert.equal(restore(reply, r.map), 'Contact a@example.com or +355 69 555 0142. Never store [CARD_1] or [IBAN_1].');
});

test('the same value always gets the same placeholder', () => {
  const { out } = redact('a@example.com wrote; reply to a@example.com and cc b@example.com');
  assert.equal(out, '[EMAIL_1] wrote; reply to [EMAIL_1] and cc [EMAIL_2]');
});

test('property: a random 16-digit number is redacted exactly when it passes Luhn (seeded)', () => {
  const rng = mulberry32(7);
  let valid = 0;
  for (let i = 0; i < 600; i++) {
    const digits = '4' + Array.from({ length: 15 }, () => Math.floor(rng() * 10)).join('');
    const redacted = redact(`pay ${digits} now`).r.counts.card === 1;
    assert.equal(redacted, luhnValid(digits), digits);
    if (redacted) valid++;
  }
  assert.ok(valid > 20 && valid < 150, 'both outcomes were exercised');
});

test('property: restoring a redacted text gives back the original when it has only emails and phones (seeded)', () => {
  const rng = mulberry32(11);
  const mails = ['a.b@example.com', 'sales@example.org', 'x_y+z@example.net'];
  const phones = ['+355 69 555 0142', '+39 345 555 0187', '069 555 0310'];
  for (let i = 0; i < 200; i++) {
    const text = `Hello ${mails[Math.floor(rng() * 3)]}, ring ${phones[Math.floor(rng() * 3)]} about pallet ${Math.floor(rng() * 1000)}.`;
    const r = createRedactor();
    assert.equal(restore(r.apply(text), r.map), text);
  }
});

test('PII written to slip past a filter is still redacted', () => {
  const cases = {
    'iban al47 2121 1009 0000 0002 3569 8741 please': 'iban',
    'IBAN AL47-2121-1009-0000-0002-3569-8741 please': 'iban',
    'card 4111.1111.1111.1111 expires soon': 'card',
    'call 00355 69 555 0142 tomorrow': 'phone',
    'office (069) 555 0310 mornings': 'phone',
    'London desk 020 7946 0958': 'phone',
    'mobile 0695550142': 'phone',
    'elira.hoxha [at] example.com': 'email',
    'elira.hoxha (at) example (dot) com': 'email',
    'elira dot hoxha at example dot com': 'email',
  };
  for (const [text, type] of Object.entries(cases)) {
    const { out, r } = redact(text);
    assert.equal(r.counts[type], 1, `${text} -> ${out}`);
  }
});

test('the wider patterns leave ordinary business text alone', () => {
  const texts = [
    'look at example.com for the price list',
    'IBAN AL48 2121 1009 0000 0002 3569 8741 has a bad checksum',
    'version 1.2.3.4.5.6.7.8.9.1.2.3.4 shipped',
    'price 1.250.000 ALL for 18 pallets',
    'invoice 2026 1119 0001 is paid',
    'between 2026-11-19 and 2026-12-01',
  ];
  for (const text of texts) {
    const { out } = redact(text);
    assert.equal(out, text);
  }
});

test('a spelled-out email comes back in the reply exactly as the user wrote it', () => {
  const r = createRedactor();
  const out = r.apply('Reply to elira.hoxha [at] example.com');
  assert.equal(restore(`Sent to ${out.slice(9)}`, r.map), 'Sent to elira.hoxha [at] example.com');
});
