import test from 'node:test';import assert from 'node:assert/strict';
import {readVersion,assertActiveDeployment}from'./metadata.mjs';
const notFound=()=>Object.assign(Error('secret must not be logged'),{status:404});
function clock(){let t=0;return{now:()=>t,sleep:async ms=>{t+=ms;}};}
test('transient 404 retries only GET, exact same URL, no body',async()=>{const calls=[];const result={modules:['exact']};const api=async(...args)=>{calls.push(args);if(calls.length<3)throw notFound();return result;};assert.equal(await readVersion(api,'version',clock()),result);assert.deepEqual(calls,[['version','GET',undefined,10000],['version','GET',undefined,9000],['version','GET',undefined,8000]]);});
test('persistent 404 bounded attempts',async()=>{let count=0;await assert.rejects(readVersion(async()=>{count++;throw notFound();},'v',clock()),/metadata unavailable/);assert.equal(count,5);});
for(const status of [401,403,429,500])test('non404 stops immediately '+status,async()=>{let n=0;await assert.rejects(readVersion(async()=>{n++;throw Object.assign(Error('secret'),{status});},'v',clock()),/metadata unavailable/);assert.equal(n,1);});
test('malformed response parse failure stops',async()=>{let n=0;await assert.rejects(readVersion(async()=>{n++;throw SyntaxError('secret');},'v',clock()),/metadata unavailable/);assert.equal(n,1);});
test('deadline blocks additional GET',async()=>{let n=0;await assert.rejects(readVersion(async()=>{n++;throw notFound();},'v',{...clock(),budgetMs:1000}),/metadata deadline/);assert.equal(n,1);});
test('late response fails',async()=>{const c=clock();await assert.rejects(readVersion(async()=>{await c.sleep(10000);return{};},'v',c),/metadata unavailable/);});
test('module mismatch remains an assertion, no retries on successful GET',async()=>{let n=0;const r=await readVersion(async()=>{n++;return{modules:['wrong']};},'v',clock());assert.throws(()=>assert.deepEqual(r.modules,['expected']));assert.equal(n,1);});
test('active deployment requires exact sole version and 100%',()=>{assertActiveDeployment({deployments:[{versions:[{version_id:'v',percentage:100}]}]},'v');for(const d of [null,{}, {deployments:[]},{deployments:[{versions:[{version_id:'other',percentage:100}]}]},{deployments:[{versions:[{version_id:'v',percentage:99}]}]},{deployments:[{versions:[{version_id:'v',percentage:100},{version_id:'b',percentage:0}]}]}])assert.throws(()=>assertActiveDeployment(d,'v'));});
// Static integration gates supplement injected GET behavior tests above. No live API.
import {readFile}from'node:fs/promises';
test('both live paths route only version GET through shared retry',async()=>{for(const name of ['run.mjs','cleanup.mjs']){const s=await readFile(new URL(name,import.meta.url),'utf8');assert.match(s,/import \{readVersion,assertActiveDeployment\} from '\.\/metadata\.mjs'/);assert(s.includes("readVersion(api,base+'/versions/'"));assert.match(s,/AbortSignal\.timeout\(timeoutMs\)/);assert.match(s,/e\.status=r\.status/);assert.match(s,/assertActiveDeployment\(await api\(script\+'\/deployments'\),/);assert.match(s,/assert\.deepEqual\([vr]\.modules,/);assert.match(s,/WATCH_DB_PASSWORD',type:'secret_text'/);assert.match(s,/assert\.equal\(\([vr]\.urls\?\?\[\]\)\.length,0\)/);assert.match(s,/previews_enabled/);assert.doesNotMatch(s,/readVersion\([^\n]*POST/);}});
test('probe cannot arm before version and privacy verification',async()=>{const s=await readFile(new URL('run.mjs',import.meta.url),'utf8');const check=s.indexOf('await verifyVersion(v.id,modules,probeBindings);await verifyPrivacy();');const arm=s.indexOf("stage='arm-one-minute-readonly-probe'");assert(check>0&&arm>check);assert.match(s,/finally\{/);assert.match(s,/if\(changed&&rollbackPayload\)/);});

test('live probe binds Hyperdrive only for the temporary version',async()=>{
 const s=await readFile(new URL('run.mjs',import.meta.url),'utf8');
 assert.match(s,/CF_HYPERDRIVE_ID/);
 assert.match(s,/name:'HYPERDRIVE',type:'hyperdrive'/);
 assert.match(s,/bindings:\[\.\.\.rollbackPayload\.bindings,\{name:'HYPERDRIVE'/);
 assert.doesNotMatch(s,/rollbackPayload=\{[^\n]*HYPERDRIVE/);
});

test('Hyperdrive ID accepts exact compact or canonical UUID and rejects malformed values',async()=>{
 const s=await readFile(new URL('run.mjs',import.meta.url),'utf8');
 const match=s.match(/const hyperdriveIdPattern=(\/\^\(\?:\[0-9a-f\]\{32\}\|\[0-9a-f\]\{8\}[^;]+\/i);/);
 assert(match,'runtime Hyperdrive ID pattern is present');
 const pattern=Function('return '+match[1])();
 assert(pattern.test('0123456789abcdef0123456789abcdef'));
 assert(pattern.test('01234567-89ab-cdef-0123-456789abcdef'));
 for(const value of ['','0123456789abcdef0123456789abcde','g123456789abcdef0123456789abcdef','01234567-89ab-cdef-0123-456789abcdef-','0123456789abcdef0123456789abcdef00']) assert.equal(pattern.test(value),false);
});
