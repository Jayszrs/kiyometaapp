import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, after, beforeEach } from 'node:test';
import { indexedDB } from 'fake-indexeddb';
import { storageUrl, memoryStorage } from './loadRecoveryModule.mjs';
globalThis.indexedDB = indexedDB;
globalThis.localStorage = memoryStorage();
beforeEach(() => localStorage.clear());
import ts from 'typescript';
let source = readFileSync(new URL('../src/lib/ocrClient.ts', import.meta.url), 'utf8')
  .replace('import { diagnosticFetch, flushOcrDiagnostics } from "./diagnostics";', 'const diagnosticFetch = (...args) => fetch(...args); const flushOcrDiagnostics = async () => {};')
  .replace('import { supabase } from "./supabaseClient";', 'const supabase = {auth:{getSession:async()=>({data:{session:{access_token:"test-token",user:{id:"ocr-user"}}}})}};')
  .replace('import.meta.env.VITE_OCR_URL', 'undefined').replace('"./recoveryStorage"', JSON.stringify(storageUrl));
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}});
const diagnostic = console.error;
console.error=()=>{};
after(()=>{console.error=diagnostic;});
const normalTimer=(callback,ms)=>{if(ms<300000)queueMicrotask(callback);return 0;};
globalThis.window=Object.assign(new EventTarget(),{location:{origin:'https://test.invalid'},setTimeout:normalTimer,clearTimeout});
const {runOcr,OcrError,getOcrRecovery,preparePhoto,isHeicPhoto,hasHeifHeader}=await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
Object.defineProperty(globalThis, 'navigator', {value:{onLine:true},configurable:true});
const file = new File(['pixels'],'camera.jpg',{type:'image/jpeg'});
const response=body=>({ok:true,json:async()=>body});
const lines=[{text:'数量',x0:0,y0:0,x1:50,y1:20,score:.99}];

test('an HEIC with an MP4 filename or MIME type is prepared as the full photo', async () => {
  const bytes = Buffer.concat([Buffer.from([0,0,0,24]), Buffer.from('ftypheic\0\0\0\0mif1heic')]);
  const mislabeled = new File([bytes], 'camera.mp4', {type:'video/mp4'});
  assert.equal(await hasHeifHeader(mislabeled), true);
  assert.equal(isHeicPhoto(new File([bytes], 'camera.heic.mp4')), true);
  globalThis.fetch = async (url) => {
    assert.match(url, /prepare-image$/);
    return { ok:true, blob:async()=>new Blob(['full image'], {type:'image/jpeg'}) };
  };
  assert.equal((await preparePhoto(mislabeled,new AbortController().signal)).type, 'image/jpeg');
});

test('offline scan stores the source before waiting for the connection', async () => {
  navigator.onLine = false;
  globalThis.fetch = async () => { throw Error('must not upload offline'); };
  try {
    await assert.rejects(runOcr(file, undefined, undefined, 'ocr-user'), error => error.kind === 'offline');
    assert.equal(getOcrRecovery('ocr-user')?.name, 'camera.jpg');
  } finally { navigator.onLine = true; }
  globalThis.fetch = async (_url, request) => request?.method === 'POST'
    ? response({id:'offline-job'}) : response({status:'done',result:{lines}});
  assert.deepEqual(await runOcr(), lines);
});

test('HEIC crop preparation converts once without starting OCR; JPEG stays local',async()=>{
  const source=new File(['heic pixels'],'tablet.HEIC');
  const jpeg=new Blob(['jpeg pixels'],{type:'image/jpeg'});
  const controller=new AbortController();
  const calls=[];
  globalThis.fetch=async(url,request)=>{
    calls.push(url);
    assert.equal(request.headers.Authorization,'Bearer test-token');
    assert.equal(request.body.get('file').name,'tablet.HEIC');
    assert.equal(request.signal,controller.signal);
    return {ok:true,blob:async()=>jpeg};
  };
  assert.ok(isHeicPhoto(source));
  assert.ok(isHeicPhoto(new File(['pixels'],'tablet',{type:'image/heif'})));
  assert.equal(await preparePhoto(source,controller.signal),jpeg);
  assert.equal(await preparePhoto(file,controller.signal),file);
  assert.deepEqual(calls,['https://test.invalid/ocr/prepare-image']);
});

test('failed HEIC preparation surfaces an error without starting OCR',async()=>{
  let calls=0;
  globalThis.fetch=async()=>{calls++;return {ok:false,status:400};};
  await assert.rejects(preparePhoto(new File(['bad'],'tablet.heic'),new AbortController().signal),error=>error.kind==='unreadable');
  assert.equal(calls,1);
});

test('OCR failures are typed and never expose service details',async()=>{
  for (const [status,kind] of [[524,'timeout'],[504,'timeout'],[422,'unreadable'],[503,'service'],[429,'busy'],[401,'auth'],[413,'size']]) {
    globalThis.fetch=async()=>({ok:false,status,json:async()=>({detail:'private traceback'})});
    await assert.rejects(runOcr(file),error=>error instanceof OcrError && error.kind===kind && !error.message.includes('HTTP') && !error.message.includes('private'));
  }
});

test('job upload occurs once; polling waits for queued/running result',async()=>{
  const deadlines=[];
  window.setTimeout=(callback,ms)=>{deadlines.push(ms);return normalTimer(callback,ms);};
  let uploads=0, polls=0;
  globalThis.fetch=async(url,request)=>{
    if(request.method==='POST') {uploads++;assert.equal(request.body.get('file').name,'camera.jpg');return response({id:'scan-1'});}
    assert.ok(url.endsWith('/ocr/jobs/scan-1'));
    polls++;
    return response(polls===1?{status:'queued'}:polls===2?{status:'running'}:{status:'done',result:{lines}});
  };
  assert.deepEqual(await runOcr(file),lines);
  assert.equal(uploads,1); assert.equal(polls,3);
  assert.ok(deadlines.includes(330000)); assert.ok(!deadlines.includes(90000));
  window.setTimeout=normalTimer;
});

test('OCR progress follows backend stages without timer advancement',async()=>{
  const stages=[];
  const pending=[{status:'queued',stage:'queued'},{status:'running',stage:'preparing'},
    {status:'running',stage:'preparing'},{status:'running',stage:'recognizing'},
    {status:'done',result:{lines}}];
  globalThis.fetch=async(url,request)=>response(request.method==='POST'?{id:'progress-job'}:pending.shift());
  assert.deepEqual(await runOcr(file,undefined,stage=>stages.push(stage)),lines);
  assert.deepEqual(stages,['uploading','queued','queued','preparing','preparing','recognizing']);
});

test('backend terminal failure ends scan with the actual error kind',async()=>{
  globalThis.fetch=async(url,request)=>response(request.method==='POST'?{id:'scan-1'}:{status:'error',error:'timeout'});
  await assert.rejects(runOcr(file),error=>error.kind==='timeout');
});

test('closing OCR detaches polling, preserves the job, and never cancels backend work',async()=>{
  const controller = new AbortController();
  const calls=[];
  globalThis.fetch=async(url,request)=>{
    calls.push(request.method??'GET');
    if(request.method==='POST')return response({id:'scan-1'});
    if(request.method==='DELETE')return response({status:'cancelling'});
    controller.abort();return response({status:'running'});
  };
  await assert.rejects(runOcr(file,controller.signal),error=>error.kind==='timeout');
  assert.deepEqual(calls,['POST','GET']);
  assert.equal(getOcrRecovery('ocr-user').id,'scan-1');
  globalThis.fetch=async()=>response({status:'done',result:{lines}});
  assert.deepEqual(await runOcr(),lines);
});

test('transient polling failure resumes the existing job without re-upload',async()=>{
  let uploads=0,polls=0;
  globalThis.fetch=async(url,request)=>{
    if(request.method==='POST'){uploads++;return response({id:'scan-1'});}
    if(++polls===1)throw new Error('temporary network interruption');
    return response({status:'done',result:{lines}});
  };
  assert.deepEqual(await runOcr(file),lines);assert.equal(uploads,1);
});

test('frontend deadline aborts a genuinely stuck request',async()=>{
  window.setTimeout=callback=>{queueMicrotask(callback);return 0;};
  globalThis.fetch=async(url,request)=>{if(request.signal.aborted) throw new Error('aborted');return new Promise((resolve,reject)=>request.signal.addEventListener('abort',()=>reject(new Error('aborted'))));};
  await assert.rejects(runOcr(file),error=>error.kind==='timeout');
  window.setTimeout=normalTimer;
});

test('extended network loss preserves the job for reconnect without another upload',async()=>{
  let uploads=0;
  globalThis.fetch=async(url,request)=>{if(request.method==='POST'){uploads++;return response({id:'scan-offline'});}throw new TypeError('network disconnected');};
  await assert.rejects(runOcr(file),error=>error.kind==='connection');
  assert.equal(getOcrRecovery('ocr-user').id,'scan-offline');
  globalThis.fetch=async()=>response({status:'done',result:{lines}});
  assert.deepEqual(await runOcr(),lines);assert.equal(uploads,1);
});
test('reopening a completed scan uses its persisted result without network',async()=>{
  globalThis.fetch=async(url,request)=>response(request.method==='POST'?{id:'completed'}:{status:'done',result:{lines}});
  await runOcr(file);
  globalThis.fetch=async()=>{assert.fail('completed result should be local');};
  assert.deepEqual(await runOcr(),lines);
});
test('lost upload acknowledgement recovers saved source bytes on reopen',async()=>{
  globalThis.fetch=async()=>{throw new TypeError('response lost during upload');};
  await assert.rejects(runOcr(file));
  let uploads=0;
  globalThis.fetch=async(url,request)=>{
    if(request.method==='POST'){uploads++;assert.equal(await request.body.get('file').text(),'pixels');return response({id:'deduplicated'});}
    return response({status:'done',result:{lines}});
  };
  assert.deepEqual(await runOcr(),lines);assert.equal(uploads,1);
});
test('service restart recovers a missing job from persisted source bytes',async()=>{
  const controller=new AbortController();
  globalThis.fetch=async(url,request)=>{if(request.method==='POST')return response({id:'old-job'});controller.abort();return response({status:'running'});};
  await assert.rejects(runOcr(file,controller.signal));
  let uploads=0;
  globalThis.fetch=async(url,request)=>{
    if(url.endsWith('/old-job'))return {ok:false,status:404};
    if(request.method==='POST'){uploads++;return response({id:'replacement-job'});}
    return response({status:'done',result:{lines}});
  };
  assert.deepEqual(await runOcr(),lines);assert.equal(uploads,1);
});
