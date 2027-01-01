import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addLine, cleanCart, estimate, groupDigits, lineTotal, MAX_LINES, MAX_QTY, paymentState } from './cart.ts';
import { orderSteps, requestSteps, tone } from './progress.ts';

const line = (variantId, quantity = 1) => ({ productId: 'p', variantId, quantity });

test('cart keeps the API limits: 10 of one item, 20 items', () => {
  assert.deepEqual(addLine([line('a', MAX_QTY)], 'p', 'a'), { ok: false, reason: 'MAX_QTY' });
  const full = Array.from({ length: MAX_LINES }, (_, i) => line(`v${i}`));
  assert.deepEqual(addLine(full, 'p', 'new'), { ok: false, reason: 'MAX_LINES' });
  assert.equal(addLine(full, 'p', 'v0').lines[0].quantity, 2);
});

test('adding does not change the list it was given', () => {
  const before = [line('a')];
  addLine(before, 'p', 'a');
  assert.equal(before[0].quantity, 1);
});

test('damaged storage is dropped, not shown', () => {
  assert.deepEqual(cleanCart({}), []);
  assert.deepEqual(cleanCart([null, { variantId: 1 }, line('a', 99), line('a', 2), line('b', -3)]), [line('a', 10), line('b', 1)]);
});

test('SRS 4.1: large amounts stay exact', () => {
  assert.equal(lineTotal('9007199254740993', 1), '9007199254740993');
  assert.equal(groupDigits('9007199254740993'), '9,007,199,254,740,993');
  assert.equal(groupDigits('1234.50'), '1,234.50');
});

test('SRS 6.3: tax rounds per line, half up, and the delivery fee is not taxed', () => {
  const r = estimate([{ priceYER: '10', quantity: 1 }, { priceYER: '30', quantity: 1 }], '5', '1000');
  assert.deepEqual(r, { subtotal: '40', tax: '3', fee: '1000', total: '1043' });
});

test('SRS 6.4: payment status comes from the invoice, not from the order status', () => {
  const inv = (paidAmount, remainingAmount, status = 'ISSUED') => ({ status, paidAmount, remainingAmount });
  assert.equal(paymentState(null), null);
  assert.equal(paymentState(inv('0', '500', 'CANCELLED')), null);
  assert.equal(paymentState(inv('0', '500')), 'UNPAID');
  assert.equal(paymentState(inv('200', '300')), 'PARTIALLY_PAID');
  assert.equal(paymentState(inv('500', '0')), 'PAID');
});

test('progress: side statuses show no position', () => {
  assert.deepEqual(orderSteps('CANCELLED'), []);
  assert.equal(orderSteps('CONFIRMED').find((s) => s.current).status, 'CONFIRMED');
  assert.ok(requestSteps('software', 'IN_PROGRESS').some((s) => s.current));
  assert.deepEqual(requestSteps('repair', 'UNREPAIRABLE'), []);
  assert.equal(tone('UNREPAIRABLE'), 'danger');
});
