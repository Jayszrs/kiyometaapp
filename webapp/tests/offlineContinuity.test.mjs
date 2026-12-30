import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexedDB } from 'fake-indexeddb';
import { memoryStorage, moduleUrl, storageUrl } from './loadRecoveryModule.mjs';

globalThis.localStorage = memoryStorage();
globalThis.indexedDB = indexedDB;
globalThis.window = new EventTarget();
Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
const { backupDeviceWork, writeRecovery, readRecovery } = await import(storageUrl);

test('snapshots run offline every 24 hours and contain only data owned by the account', async () => {
  const now = 10_000;
  const day = 86_400_000;
  writeRecovery('alice', 'entry-form', { orderNumber: 'A-01' });
  writeRecovery('bob', 'entry-form', { orderNumber: 'B-01' });
  localStorage.setItem('auth-token', 'test-token');
  const first = await backupDeviceWork('alice', now);
  assert.deepEqual(Object.keys(first.records), ['entry-form']);
  assert.equal(JSON.parse(first.records['entry-form']).orderNumber, 'A-01');
  writeRecovery('alice', 'outbox', [{ id: 'offline-2' }]);
  assert.deepEqual(await backupDeviceWork('alice', now + day - 1), first);
  const [one, two] = await Promise.all([backupDeviceWork('alice', now + day), backupDeviceWork('alice', now + day)]);
  assert.equal(one.createdAt, now + day);
  assert.deepEqual(one, two);
  assert.deepEqual(JSON.parse(one.records.outbox), [{ id: 'offline-2' }]);
});

test('reconnecting can sync a production edit even when the progress page is closed', async () => {
  const owner = 'production-user';
  const key = 'order-id\u0000operation-id';
  const draft = { status: 'in_progress', actualMinutes: '4', processedQuantity: '3', completedQuantity: '1', baseVersion: 2,
    actualTimeBasis: 'per_unit', conflict: false, readyToSave: true, requestId: 'request-id', existingId: 'task-id', completedAt: null };
  writeRecovery(owner, 'production-task-drafts', { [key]: draft });
  writeRecovery(owner, 'production-cache', { tasks: [{ id: 'task-id', orderId: 'order-id', operationId: 'operation-id', version: 2 }] });
  const submissions = [];
  globalThis.productionSyncFixture = {
    supabase: { auth: { getSession: async () => ({ data: { session: { user: { id: owner } } } }) } },
    async saveProductionTask(payload) {
      submissions.push(payload);
      return { id: 'task-id', orderId: payload.orderId, operationId: payload.operationId, version: 3 };
    },
  };
  const { syncProductionDrafts } = await import(moduleUrl('productionOutbox.ts', {
    'import { saveProductionTask, StaleProductionTaskError, type ProductionTaskProgress, type ProductionTaskStatus } from "./operations";':
      'const { saveProductionTask } = globalThis.productionSyncFixture; class StaleProductionTaskError extends Error {}',
    'import { isRetryable } from "./orderOutbox";': 'const isRetryable = () => false;',
    'import { supabase } from "./supabaseClient";': 'const { supabase } = globalThis.productionSyncFixture;',
    '"./resultCodes"': JSON.stringify(moduleUrl('resultCodes.ts')),
    '"./recoveryStorage"': JSON.stringify(storageUrl),
  }));
  await syncProductionDrafts(owner);
  assert.equal(submissions.length, 0);
  navigator.onLine = true;
  await Promise.all([syncProductionDrafts(owner), syncProductionDrafts(owner)]);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].requestId, 'request-id');
  assert.equal(submissions[0].expectedVersion, 2);
  assert.deepEqual(readRecovery(owner, 'production-task-drafts'), {});
  assert.equal(readRecovery(owner, 'production-cache').tasks[0].version, 3);
});
