import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

test('clearing local recovery removes only the signed-out account', async () => {
  const values = new Map();
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  const previousEvent = globalThis.Event;
  globalThis.localStorage = {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
  globalThis.window = { dispatchEvent() {} };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  try {
    const source = readFileSync(new URL('../src/lib/recoveryStorage.ts', import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
    });
    const storage = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
    storage.writeRecovery('account-a', 'data-cache', { secret: 'a' });
    storage.writeRecovery('account-a', 'outbox', { secret: 'a' });
    storage.writeRecovery('account-b', 'data-cache', { secret: 'b' });
    values.set('kiyometa-language', 'ja');
    storage.clearRecoveryForOwner('account-a');
    assert.equal(storage.readRecovery('account-a', 'data-cache'), undefined);
    assert.equal(storage.readRecovery('account-a', 'outbox'), undefined);
    assert.deepEqual(storage.readRecovery('account-b', 'data-cache'), { secret: 'b' });
    assert.equal(values.get('kiyometa-language'), 'ja');
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.window = previousWindow;
    globalThis.Event = previousEvent;
  }
});
