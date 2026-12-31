import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { memoryStorage, moduleUrl, storageUrl } from './loadRecoveryModule.mjs';

const { parseDeviceBackup, restoreDeviceBackup, serializeDeviceBackup } = await import(moduleUrl('deviceBackup.ts', {
  '"./recoveryStorage"': JSON.stringify(storageUrl),
}));
const { readRecovery, writeRecovery } = await import(storageUrl);
const owner = 'test-operator';
const other = 'another-operator';
const id = '6db92ec6-e05c-4102-bdf6-1d61dd291b9a';
const createdAt = Date.UTC(2026, 11, 30);
beforeEach(() => { globalThis.localStorage = memoryStorage(); });

test('a legacy download restores a guided draft and never imports authentication cache', () => {
  const slot = `guided-${id}-client-form`;
  const records = {
    'profile-cache': JSON.stringify({ id: owner, role: 'administrator' }),
    'scan-routing': JSON.stringify({ stage: 'need-client', orderId: id, data: { client: 'Draft client', productName: 'Product' } }),
    [slot]: JSON.stringify({ id: 'local-client', name: 'Restored client' }),
    'ocr-job': JSON.stringify({ name: 'unfinished.heic' }),
  };
  const imported = parseDeviceBackup(JSON.stringify({ createdAt, records }), owner);
  writeRecovery(other, slot, { name: 'Other user' });
  restoreDeviceBackup(owner, imported);
  assert.equal(readRecovery(owner, 'scan-routing').orderId, id);
  assert.equal(readRecovery(owner, slot).name, 'Restored client');
  assert.equal(readRecovery(other, slot).name, 'Other user');
  assert.equal(readRecovery(owner, 'profile-cache'), undefined);
  assert.equal(readRecovery(owner, 'ocr-job'), undefined);
});

test('both file formats reject a different account and invalid files before writing', () => {
  const records = { 'profile-cache': JSON.stringify({ id: other }), page: '"client-master"' };
  assert.throws(() => parseDeviceBackup(JSON.stringify({ createdAt, records }), owner), { reason: 'account' });
  const exported = serializeDeviceBackup(other, { createdAt, records });
  assert.equal(JSON.parse(exported).records['profile-cache'], undefined);
  assert.throws(() => parseDeviceBackup(exported, owner), { reason: 'account' });
  assert.throws(() => parseDeviceBackup(serializeDeviceBackup(owner, { createdAt, records: { page: '"invalid-page"' } }), owner), { reason: 'invalid' });
  assert.equal(localStorage.length, 0);
});

test('restoring preserves existing outbox requests and uses the original ID for restored submissions', () => {
  const requestId = 'ba47aa66-e8f2-4cb0-8bbd-8c88232aa202';
  const otherId = '417cab85-85a0-4b53-adc3-fa6851ba27a5';
  const order = { id, quantity: 1, orderAmount: 200, orderNumber: '01', client: 'Client', orderDate: '', deliveryDate: '', productName: 'Product' };
  const item = { requestId, order, state: 'pending', attempted: true };
  const newer = { ...item, requestId: otherId, order: { ...order, quantity: 2 } };
  const incoming = { ...item, requestId: '20847fa9-d040-4ebc-9945-ae8a4f921140', order: { ...order, id: otherId } };
  writeRecovery(owner, 'outbox', [newer]);
  const imported = parseDeviceBackup(serializeDeviceBackup(owner, { createdAt, records: { outbox: JSON.stringify([item, incoming]) } }), owner);
  restoreDeviceBackup(owner, imported);
  assert.deepEqual(readRecovery(owner, 'outbox'), [newer, incoming]);
});

test('restore rolls back applied slots when local storage runs out during the write', () => {
  writeRecovery(owner, 'page', 'order-entry');
  const setItem = localStorage.setItem;
  localStorage.setItem = (key, value) => {
    if (key.endsWith(':invoice-note')) throw new Error('Quota exceeded');
    setItem(key, value);
  };
  assert.throws(() => restoreDeviceBackup(owner, { createdAt, records: { page: '"home"', 'invoice-note': '"draft"' } }), /Quota exceeded/);
  assert.equal(readRecovery(owner, 'page'), 'order-entry');
  assert.equal(readRecovery(owner, 'invoice-note'), undefined);
});
