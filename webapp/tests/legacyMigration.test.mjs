import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moduleUrl } from './loadRecoveryModule.mjs';

const { invoiceSelectionIssue } = await import(moduleUrl('billingDocuments.ts'));
const { defaultWorkCalendar, availableWorkMinutes, capacityByDate, deadlineCapacity } = await import(moduleUrl('calendarCapacity.ts'));
const order = (id, overrides = {}) => ({ id, client: 'Client A', deliveryDate: '2026-09-07', progress: 'In production', requiredManhours: 480, workedManhours: 0, orderAmount: 1000, ...overrides });

test('invoice accepts one client and rejects hidden cross-client selections, incomplete loads, cancelled and zero-value orders', () => {
  const rows = [order('a'), order('b'), order('c', { client: 'Client B' })];
  assert.equal(invoiceSelectionIssue(rows, ['a', 'b']), null);
  assert.equal(invoiceSelectionIssue(rows, ['a', 'a']), null);
  assert.equal(invoiceSelectionIssue(rows, ['a', 'c']), 'mixed');
  assert.equal(invoiceSelectionIssue(rows.slice(0, 1), ['a', 'b']), 'missing');
  assert.equal(invoiceSelectionIssue(rows, []), 'empty');
  assert.equal(invoiceSelectionIssue([order('a', { progress: 'Cancelled' })], ['a']), 'ineligible');
  assert.equal(invoiceSelectionIssue([order('a', { orderAmount: 0 })], ['a']), 'ineligible');
});

test('capacity matches an eight-hour workday, Sunday closure and a registered Monday holiday', () => {
  const calendar = { ...defaultWorkCalendar, holidays: ['2026-09-07', '2026-09-07'] };
  assert.equal(availableWorkMinutes('2026-09-04', '2026-09-04', calendar), 0);
  assert.equal(availableWorkMinutes('2026-09-04', '2026-09-05', calendar), 480);
  assert.equal(availableWorkMinutes('2026-09-04', '2026-09-06', calendar), 480);
  assert.equal(availableWorkMinutes('2026-09-04', '2026-09-07', calendar), 480);
  assert.equal(availableWorkMinutes('2026-09-04', '2026-09-08', calendar), 960);
  assert.equal(availableWorkMinutes('2026-09-08', '2026-09-04', calendar), -960);
  assert.equal(availableWorkMinutes('2026-09-04', '2026-09-18', defaultWorkCalendar), 12 * 480);
});

test('cumulative workload includes overdue work outside the visible week and responds to headcount', () => {
  const rows = [order('overdue', { deliveryDate: '2026-08-01', workedManhours: 120 }), order('due'), order('shipped', { progress: 'Shipped' }), order('done', { progress: 'Complete' }), order('cancelled', { progress: 'Cancelled' }), order('overrun', { workedManhours: 600 })];
  const dates = ['2026-09-08', '2026-09-04'];
  const two = capacityByDate(rows, dates, '2026-09-04', 2, defaultWorkCalendar);
  assert.equal(two.get('2026-09-04').workloadHoursPerPerson, 3);
  assert.equal(two.get('2026-09-08').workloadHoursPerPerson, 7);
  assert.equal(capacityByDate(rows, dates, '2026-09-04', 1, defaultWorkCalendar).get('2026-09-08').workloadHoursPerPerson, 14);
  assert.equal(capacityByDate(rows, dates, '2026-09-04', 0, defaultWorkCalendar).get('2026-09-08').workloadHoursPerPerson, null);
});

test('deadline matrix preserves negative margins and converts days using configured working hours', () => {
  assert.deepEqual(deadlineCapacity('2026-09-04', '2026-09-05', 960, defaultWorkCalendar), { available: [1, 8, 480], required: [2, 16, 960], margin: [-1, -8, -480] });
  const shorter = { ...defaultWorkCalendar, hoursPerDay: 4 };
  assert.equal(deadlineCapacity('2026-09-04', '2026-09-05', 480, shorter).margin[2], -240);
});
