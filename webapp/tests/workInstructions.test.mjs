import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { moduleUrl } from './loadRecoveryModule.mjs';

const { workInstructionData } = await import(moduleUrl('workInstructions.ts'));
const require = createRequire(import.meta.url);
const runtime = pathToFileURL(require.resolve('react/jsx-runtime')).href;
const source = readFileSync(new URL('../src/components/WorkInstructionDocument.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText.replaceAll('"react/jsx-runtime"', JSON.stringify(runtime));
const { default: WorkInstructionDocument } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);

const order = { id: 'order-a', orderNumber: 'ORD-021', client: 'Client A', productName: 'Bracket', productId: 'product-a', orderDate: '2027-01-02', deliveryDate: '2027-01-12', quantity: 6, completedTasks: [true, false] };
const product = { id: 'product-a', productNumber: 'P-002', tasks: [{ content: 'Cut', time: 3 }, { content: 'Weld', time: 10 }] };
const render = (data = workInstructionData(order, product), props = {}) => renderToStaticMarkup(React.createElement(WorkInstructionDocument, { data, lang: 'en', ...props }));

test('instructions retrieve order fields and product processes in registered order', () => {
  const data = workInstructionData(order, product);
  assert.equal(data.orderNumber, 'ORD-021');
  assert.equal(data.productNumber, 'P-002');
  assert.equal(data.quantity, 6);
  assert.equal(data.orderDate, '2027/01/02');
  assert.equal(data.deliveryDate, '2027/01/12');
  assert.deepEqual(data.tasks, [{ content: 'Cut', completed: true }, { content: 'Weld', completed: false }]);
});

test('checkmarks are specific to the order and never default to completed', () => {
  assert.deepEqual(workInstructionData({ ...order, completedTasks: [] }, product).tasks.map(task => task.completed), [false, false]);
  assert.deepEqual(workInstructionData({ ...order, completedTasks: [false, true] }, product).tasks.map(task => task.completed), [false, true]);
  assert.deepEqual(order.completedTasks, [true, false]);
});

test('document keeps legacy substance without BOM, manual operator fields, or actual-time columns', () => {
  const html = render();
  for (const expected of ['Work Instructions', 'ORD-021', 'Client A', 'Bracket', 'P-002', '2027/01/02', '2027/01/12', 'Task 1', 'Task 2', 'Cut', 'Weld']) assert.ok(html.includes(expected), expected);
  assert.match(html, /<table class="wi-details"/);
  assert.equal((html.match(/<tr>/g) ?? []).length, 4);
  assert.doesNotMatch(html, /<dl>|<dd>|Task1|Task2/);
  assert.doesNotMatch(html, /Operator|BOM|Actual min|Processed qty|Completed qty|Planned min|fill in by hand/);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, /aria-checked="false"/);
});

test('interactive document includes current React checkmarks in printable HTML', () => {
  const html = render(undefined, { onToggle() {} });
  assert.match(html, /class="wi-check wi-print-only">✓<\/span>/);
  assert.match(html, /class="wi-check wi-print-only"><\/span>/);
  assert.match(html, /wi-screen-check\{display:none!important\}/);
});

test('missing processes have an explicit empty state and text is escaped', () => {
  assert.match(render(workInstructionData(order, null)), /No processes registered/);
  assert.match(render(workInstructionData({ ...order, client: '<script>bad()</script>' }, product)), /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.match(render(undefined, { lang: 'ja' }), /作業指示書/);
});
