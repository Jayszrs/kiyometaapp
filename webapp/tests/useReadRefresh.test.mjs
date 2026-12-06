import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moduleUrl } from './loadRecoveryModule.mjs';

const react = 'data:text/javascript,' + encodeURIComponent(`
export const useRef = v => globalThis.__refreshHooks.ref(v);
export const useEffect = f => globalThis.__refreshHooks.effect(f);
export const useCallback = f => f;
`);
const network = 'data:text/javascript,' + encodeURIComponent('export const reportConnectivityError = () => {}; export const reportConnectivityRestored = () => {};');
const { useReadRefresh } = await import(moduleUrl('useReadRefresh.ts', {
  '"react"': JSON.stringify(react),
  '"./readRefresh"': JSON.stringify(moduleUrl('readRefresh.ts')),
  '"./networkStatus"': JSON.stringify(network),
}));

for (const outcome of ['resolve', 'reject']) {
  test(`a delayed ${outcome} stays paired with its original tab after a rerender`, async () => {
    const originalWindow = globalThis.window;
    globalThis.window = new EventTarget();
    const refs = []; let cursor = 0, mounted = false, cleanup;
    globalThis.__refreshHooks = {
      ref(value) { const index = cursor++; return refs[index] ??= { current: value }; },
      effect(effect) { if (!mounted) { mounted = true; cleanup = effect(); } },
    };
    let resolve, reject;
    const pending = new Promise((a, b) => { resolve = a; reject = b; });
    const applied = [], failed = [];
    const render = (tab, read) => {
      cursor = 0;
      return useReadRefresh(read, value => applied.push([tab, value]), error => failed.push([tab, error.message]), () => {});
    };
    try {
      render('inventory', () => pending);
      const refresh = render('purchases', async () => 'purchase rows');
      if (outcome === 'resolve') resolve('inventory rows'); else reject(new Error('inventory unavailable'));
      await new Promise(r => setImmediate(r));
      if (outcome === 'resolve') assert.deepEqual(applied, [['inventory', 'inventory rows']]);
      else assert.deepEqual(failed, [['inventory', 'inventory unavailable']]);
      await refresh();
      assert.deepEqual(applied.at(-1), ['purchases', 'purchase rows']);
    } finally {
      cleanup?.(); delete globalThis.__refreshHooks; globalThis.window = originalWindow;
    }
  });
}
