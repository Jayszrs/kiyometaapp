import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import ts from 'typescript';
let source=readFileSync(new URL('../src/lib/db.ts',import.meta.url),'utf8').replace('import { supabase } from "./supabaseClient";','const supabase = globalThis.orderDbMock;').replace('import { processHeaders, startProcess, traceQuery } from "./diagnostics";','const processHeaders = () => ({}); const startProcess = () => crypto.randomUUID(); const traceQuery = query => query;');
source=source.replace('import { userError } from "./resultCodes";','const userError = () => "Save could not be confirmed.";').replace('import { genUUID } from "./uuid";','const genUUID = () => crypto.randomUUID();').replace('import { readRecovery, writeRecovery } from "./recoveryStorage";','const readRecovery = () => null; const writeRecovery = () => {};').replace('import { readRecovery, writeRecovery } from "./recoveryStorage";','const readRecovery = () => null; const writeRecovery = () => {};');
source=source.replace('import { readRecovery, writeRecovery } from "./recoveryStorage";','const readRecovery = () => null; const writeRecovery = () => {};').replace('import { readRecovery, writeRecovery } from "./recoveryStorage";','const readRecovery = () => null; const writeRecovery = () => {};');
source=source.replace('import { isConnectivityError } from "./networkStatus";','const isConnectivityError = () => false;');
source=source.replace('import { AppError } from "./resultCodes";','class AppError extends Error {}');
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}});
let updateResult,latest,patch;
globalThis.orderDbMock={from:()=>({update:values=>{patch=values;return {eq(){return this;},select(){return this;},single:async()=>updateResult};},select:()=>({eq(){return this;},maybeSingle:async()=>({data:latest,error:null})})})};
const {markPreparationPrinted,StaleOrderError,upsertOrder,submitOrderOnce}=await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
const order={id:'order-1',version:2,quantity:3,orderAmount:15000,progress:'In production'};

test('print status updates only print metadata and optimistic version',async()=>{
 updateResult={data:{id:'order-1',version:3,completed_tasks:[]},error:null};
 await markPreparationPrinted(order,'2026-10-14T01:00:00Z');
 assert.deepEqual(patch,{preparation_print_status:'completed',preparation_printed_at:'2026-10-14T01:00:00Z',version:3});
});
test('concurrent edit identifies the actual latest username',async()=>{
 updateResult={data:null,error:{code:'PGRST116'}};latest={id:'order-1',version:4,updated_by_username:'operator-rama'};
 await assert.rejects(markPreparationPrinted(order,'now'),error=>error instanceof StaleOrderError && error.latestEditor==='operator-rama' && error.message.includes('operator-rama'));
 await assert.rejects(upsertOrder(order),error=>error instanceof StaleOrderError && error.latestEditor==='operator-rama');
});
test('permission/schema failure is not misreported as another person editing',async()=>{
 const error={code:'42501',message:'permission denied'};updateResult={data:null,error};
 await assert.rejects(markPreparationPrinted(order,'now'),actual=>actual===error);
 await assert.rejects(upsertOrder(order),actual=>actual===error);
});
test('unavailable username is explicit, never fabricated',async()=>{
 updateResult={data:null,error:{code:'PGRST116'}};latest={id:'order-1',version:4};
 await assert.rejects(markPreparationPrinted(order,'now'),error=>error instanceof StaleOrderError && error.latestEditor===undefined && error.message.includes('username is unavailable'));
});

test('durable RPC binds the request to its originating account and reports genuine conflicts',async()=>{
 let args;
 orderDbMock.rpc=async(name,input)=>{assert.equal(name,'submit_order_once');args=input;return {data:{conflict:true,latest:{updated_by_username:'factory-operator-two'}},error:null,status:200};};
 await assert.rejects(submitOrderOnce('request-id',order,'account-id'),error=>error instanceof StaleOrderError && error.latestEditor==='factory-operator-two');
 assert.equal(args.p_owner_id,'account-id');
 assert.equal(args.p_request_id,'request-id');
 assert.equal(args.p_expected_version,2);
});
test('durable RPC keeps HTTP failure status so transient errors can retry safely',async()=>{
 orderDbMock.rpc=async()=>({data:null,error:{message:'upstream unavailable'},status:503});
 await assert.rejects(submitOrderOnce('request-id',order,'account-id'),error=>error.status===503 && error.message==='upstream unavailable');
});
