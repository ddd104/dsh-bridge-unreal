import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,stat,readdir,rename,symlink} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {crc32} from 'node:zlib';
import {UeInstaller} from '../src/ue-installer.mjs';
import {extractUeArchive} from '../src/ue-archive.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
// Minimal stored ZIP fixture writer. This does not use the production extractor.
function zipFiles(files){
  const local=[],central=[];let offset=0;
  for(const [path,value] of Object.entries(files)){
    const name=Buffer.from(path),data=Buffer.from(value),checksum=crc32(data),head=Buffer.alloc(30),directory=Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50);head.writeUInt16LE(20,4);head.writeUInt32LE(checksum,14);head.writeUInt32LE(data.length,18);head.writeUInt32LE(data.length,22);head.writeUInt16LE(name.length,26);
    directory.writeUInt32LE(0x02014b50);directory.writeUInt16LE(20,4);directory.writeUInt16LE(20,6);directory.writeUInt32LE(checksum,16);directory.writeUInt32LE(data.length,20);directory.writeUInt32LE(data.length,24);directory.writeUInt16LE(name.length,28);directory.writeUInt32LE(offset,42);
    local.push(head,name,data);central.push(directory,name);offset+=head.length+name.length+data.length;
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
const payload={
  'DSHUnrealBridge/DSHUnrealBridge.uplugin':JSON.stringify({FileVersion:3,VersionName:'0.5.5'}),
  'DSHUnrealBridge/Config/Knowledge/ProjectMemory.project.json':'{"roots":["Docs"]}',
  'DSHUnrealBridge/Runtime/Win64/node.exe':'test-runtime',
  'DSHUnrealBridge/Tools/knowledge-worker.mjs':'export {};',
  'DSHUnrealBridge/Tools/ProjectGraph/dist/src/commands/buildGraph.js':'export {};',
  'DSHUnrealBridge/Tools/ProjectMemorySystem/dist/src/commands/buildMemory.js':'export {};',
  'DSHUnrealBridge/Source/DSHUnrealBridge/DSHUnrealBridge.Build.cs':'// source',
};
const put=async(path,content)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,content);};
async function fixture(t,options={}){
  const root=await mkdtemp(join(tmpdir(),'dsh-installer-')),projectPath=join(root,'含 空格','Game.uproject');
  await put(projectPath,JSON.stringify({FileVersion:3,EngineAssociation:'5.8'}));
  const files=options.files??payload,bytes=zipFiles(files);
  const release={schemaVersion:1,pluginName:'DSHUnrealBridge',version:'0.5.5',platform:'win32',arch:'x64',kind:'source',testedEngine:'5.8',fileName:'DSHUnrealBridge-0.5.5-Win64-source.zip',size:bytes.length,unpackedSize:Object.values(files).reduce((sum,value)=>sum+Buffer.byteLength(value),0),fileCount:Object.keys(files).length,sha256:sha(bytes),url:'https://github.com/ddd104/dsh-bridge-unreal/releases/download/ue-v0.5.5/test.zip'};
  let requests=0;
  const installer=new UeInstaller({stateDir:join(root,'state'),platform:'win32',arch:'x64',processes:async()=>[],release,fetchImpl:async()=>{requests++;return new Response(bytes,{headers:{'content-length':String(bytes.length)}});},...options});
  t.after(async()=>{await installer.dispose();await rm(root,{recursive:true,force:true});});
  return {root,projectPath,target:join(dirname(projectPath),'Plugins','DSHUnrealBridge'),installer,bytes,requests:()=>requests};
}
async function install(f){const plan=await f.installer.inspect({projectPath:f.projectPath});f.installer.installStart({planId:plan.planId});await f.installer.pending;return f.installer.job;}

test('first installation works without a conversation or UE connection and reuses verified downloads',async t=>{
  const f=await fixture(t);
  const plan=await f.installer.inspect({projectPath:dirname(f.projectPath)});
  assert.equal(plan.installedVersion,null);assert.equal(f.requests(),0);
  f.installer.installStart({planId:plan.planId});await f.installer.pending;
  assert.equal(f.installer.job.status,'completed',f.installer.job.message);assert.equal(f.installer.job.result.requiresBuild,true);
  assert.equal((await f.installer.status()).lastProject,f.projectPath);
  assert.equal(await readFile(join(f.target,'Source/DSHUnrealBridge/DSHUnrealBridge.Build.cs'),'utf8'),'// source');
  await assert.rejects(stat(join(f.target,'Binaries')),error=>error.code==='ENOENT');
  f.installer.downloadStart();await f.installer.pending;assert.equal(f.requests(),1);
});

test('update backs up old binaries, preserves knowledge config/cache and removes stale plugin files',async t=>{
  const f=await fixture(t);
  await put(join(f.target,'DSHUnrealBridge.uplugin'),'{"VersionName":"0.5.4"}');
  await put(join(f.target,'Binaries/Win64/old.dll'),'old binary');await put(join(f.target,'obsolete.cpp'),'old source');
  await put(join(f.target,'Config/Knowledge/ProjectMemory.project.json'),'custom config');await put(join(f.target,'Cache/data.db'),'project cache');
  const job=await install(f);assert.equal(job.status,'completed',job.message);
  assert.equal(await readFile(join(f.target,'Config/Knowledge/ProjectMemory.project.json'),'utf8'),'custom config');
  assert.equal(await readFile(join(f.target,'Cache/data.db'),'utf8'),'project cache');
  assert.equal(await readFile(join(job.result.backupPath,'Binaries/Win64/old.dll'),'utf8'),'old binary');
  await assert.rejects(stat(join(f.target,'obsolete.cpp')));await assert.rejects(stat(join(f.target,'Binaries')));
});

test('failed replacement restores the previous plugin instead of leaving a partial install',async t=>{
  const f=await fixture(t,{move:async(from,to)=>{if(from.includes('.stage-')&&to.endsWith('DSHUnrealBridge'))throw new Error('simulated rename failure');return rename(from,to);}});
  await put(join(f.target,'DSHUnrealBridge.uplugin'),'{"VersionName":"old"}');await put(join(f.target,'Binaries/original.dll'),'original');
  const job=await install(f);assert.equal(job.status,'failed');assert.match(job.message,/simulated/);
  assert.equal(await readFile(join(f.target,'Binaries/original.dll'),'utf8'),'original');
  assert.deepEqual(await readdir(join(dirname(f.projectPath),'Saved/DSHUnrealBridgeInstaller')),[]);
});

test('checksum mismatch never modifies project plugin files and removes partial downloads',async t=>{
  const f=await fixture(t);f.installer.fetch=async()=>new Response(Buffer.alloc(f.bytes.length));
  const job=await install(f);assert.equal(job.status,'failed');assert.match(job.message,/SHA256/);
  await assert.rejects(stat(f.target));assert.equal((await readdir(f.installer.root)).some(name=>name.startsWith('.download-')),false);
});

test('changed project invalidates the preview before fetching or writing',async t=>{
  const f=await fixture(t),plan=await f.installer.inspect({projectPath:f.projectPath});
  await writeFile(f.projectPath,'{"FileVersion":3,"EngineAssociation":"5.8","Description":"changed"}');
  f.installer.installStart({planId:plan.planId});await f.installer.pending;
  assert.equal(f.installer.job.status,'failed');assert.match(f.installer.job.message,/发生变化/);assert.equal(f.requests(),0);
});

test('rejects running editor, unsupported engine, unrelated target and ambiguous project directory',async t=>{
  const f=await fixture(t);f.installer.processes=async()=>[{CommandLine:`UnrealEditor.exe "${f.projectPath}"`}];
  await assert.rejects(f.installer.inspect({projectPath:f.projectPath}),/关闭目标项目/);
  f.installer.processes=async()=>[{CommandLine:`UnrealEditor.exe -project="${f.projectPath}"`}];
  await assert.rejects(f.installer.inspect({projectPath:f.projectPath}),/关闭目标项目/);
  f.installer.processes=async()=>[];
  await writeFile(f.projectPath,'{"FileVersion":3,"EngineAssociation":"5.7"}');
  await assert.rejects(f.installer.inspect({projectPath:f.projectPath}),/不兼容/);
  await writeFile(f.projectPath,'{"FileVersion":3,"EngineAssociation":"5.8"}');await mkdir(f.target,{recursive:true});
  await assert.rejects(f.installer.inspect({projectPath:f.projectPath}),/不是可识别/);
  await put(join(dirname(f.projectPath),'Other.uproject'),'{}');
  await assert.rejects(f.installer.inspect({projectPath:dirname(f.projectPath)}),/多个工程/);
});

test('refuses a linked Plugins parent without touching its real target',async t=>{
  const f=await fixture(t),outside=join(f.root,'outside');await mkdir(outside);
  await symlink(outside,dirname(f.target),'junction');
  await assert.rejects(f.installer.inspect({projectPath:f.projectPath}),/符号链接|联接/);
  assert.deepEqual(await readdir(outside),[]);
});

test('project installation lock prevents concurrent replacement',async t=>{
  const f=await fixture(t);await put(join(dirname(f.projectPath),'Saved/DSHUnrealBridgeInstaller/install.lock'),'other installer');
  const job=await install(f);assert.equal(job.status,'failed');assert.match(job.message,/另一个安装/);await assert.rejects(stat(f.target));
});

test('cancelled download remains cancellable, leaves no partial archive and can be retried',async t=>{
  const f=await fixture(t);let started;
  const ready=new Promise(resolve=>started=resolve);
  f.installer.fetch=async(_url,{signal})=>{started();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));};
  const {jobId}=f.installer.downloadStart();await ready;
  assert.throws(()=>f.installer.downloadStart(),/正在执行/);
  f.installer.cancel({jobId});await f.installer.pending;assert.equal(f.installer.job.status,'cancelled');assert.equal(f.installer.cached,false);
  f.installer.fetch=async()=>new Response(f.bytes);f.installer.downloadStart();await f.installer.pending;assert.equal(f.installer.job.status,'completed');
});

test('archive rejects traversal, case collisions and forbidden binaries even with a matching release checksum',async t=>{
  const f=await fixture(t);
  for(const [index,extra] of [
    {'DSHUnrealBridge/../../escaped.txt':'bad'},
    {'DSHUnrealBridge/Binaries/old.dll':'bad'},
    {'DSHUnrealBridge/Source/Test.cpp':'a','DSHUnrealBridge/Source/test.cpp':'b'},
    {'DSHUnrealBridge/Source/CON.txt':'bad'},
  ].entries()){
    const path=join(f.root,`unsafe-${index}.zip`),destination=join(f.root,`extract-${index}`);await writeFile(path,zipFiles({...payload,...extra}));await mkdir(destination);
    await assert.rejects(extractUeArchive(path,destination));
  }
  await assert.rejects(stat(join(f.root,'escaped.txt')));
});

test('redirects to an untrusted host are refused before making the next request',async t=>{
  const f=await fixture(t);let calls=0;
  f.installer.fetch=async()=>{calls++;return new Response(null,{status:302,headers:{location:'http://127.0.0.1/private'}});};
  f.installer.downloadStart();await f.installer.pending;assert.equal(f.installer.job.status,'failed');assert.equal(calls,1);
});
