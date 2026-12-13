import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {apply,Config} from '../src/index.mjs';
import {TYPERT} from '../src/remote.mjs';
import {put,until} from './helpers/retrieval-fixture.mjs';

const sourcePath='Source/WikiSample/Lamp.cpp';
const wikiPath='ProjectKnowledge/GeneratedWiki/cpp-lamp-controller.md';
const generatedMarker='WikiDraftOnlyRadianceContent';
const paraphrase='vehicle wakes with a black dashboard';
const blueprintPath='/Game/UI/BP_Lamp.BP_Lamp';
const levelPath='/Game/Maps/WikiLab.WikiLab';
const dirtyPath='/Game/UI/BP_Dirty.BP_Dirty';
const blueprintPackage='Content/UI/BP_Lamp.uasset';
const sha1=value=>createHash('sha1').update(value).digest('hex');

async function fixture(t,{embeddings=false}={}){
  const root=await mkdtemp(path.join(tmpdir(),'DSH Wiki 集成 '));
  const disposers=[],listeners=new Map(),records=new Map(),requests=[],tools=new Map(),services=new Map();
  let server;
  t.after(async()=>{
    for(const dispose of disposers.reverse())await dispose?.();
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    await rm(root,{recursive:true,force:true});
  });
  if(embeddings){
    server=createServer(async(request,response)=>{
      let body='';
      for await(const chunk of request)body+=chunk;
      const payload=JSON.parse(body);
      requests.push(payload);
      const data=payload.input.map((input,index)=>({index,embedding:input===paraphrase||input.includes(generatedMarker)?[1,0,0,0]:[0,1,0,0]}));
      response.writeHead(200,{'content-type':'application/json'});
      response.end(JSON.stringify({data,usage:{prompt_tokens:8,total_tokens:8}}));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  }
  const fs={
    resolve:async file=>({displayPath:path.resolve(file),targetKey:path.resolve(file)}),
    processPath:target=>target.displayPath,
    processPathFromHostPath:file=>file,
    stat:async target=>{
      try{
        const info=await stat(target.displayPath);
        return {type:info.isDirectory()?'directory':info.isFile()?'file':'other'};
      }catch(error){if(error.code!=='ENOENT')throw error;}
    },
    listDir:async target=>(await readdir(target.displayPath,{withFileTypes:true})).map(entry=>({name:entry.name,type:entry.isDirectory()?'directory':entry.isFile()?'file':'other'})),
  };
  const credentials={
    readRecord:async key=>records.get(key),
    describeRecord:async key=>({configured:records.has(key),writable:true}),
    modifyRecord:async(key,change)=>records.set(key,await change(records.get(key))),
    deleteRecord:async key=>records.delete(key),
  };
  const ctx={
    get:name=>({fs,credentials})[name],
    tools:{register:tool=>tools.set(tool.name,tool)},systemPrompt:{section(){}},typert:{register(){}},
    provide:(name,value)=>services.set(name,value),effect:factory=>disposers.push(factory()),
    on:(name,listener)=>{listeners.set(name,listener);return()=>listeners.delete(name);},
  };
  const config=Config({port:0,stateDir:path.join(root,'state'),requireApproval:false,
    ...(server?{embeddingEnabled:true,embeddingBaseUrl:`http://127.0.0.1:${server.address().port}/v1`,embeddingModel:'wiki-test-vector'}:{})});
  await apply(ctx,config);
  const remote=services.get('unrealBridge');
  const agent={session:{id:randomUUID()}};
  async function project(name){
    const dir=path.join(root,name),projectPath=path.join(dir,'WikiSample.uproject'),editorId=randomUUID();
    await put(projectPath,JSON.stringify({FileVersion:3,Modules:[{Name:'WikiSample',Type:'Runtime',LoadingPhase:'Default'}]}));
    await put(path.join(dir,sourcePath),'namespace WikiSample { int RestoreLamp(){ return 1; } }\n');
    await put(path.join(dir,'ProjectKnowledge/Team.md'),'# 团队约定\n提交前需核对工程设置。\n');
    remote.bridge.editors.set(editorId,{editorId,project:name,projectPath,capabilities:['project_knowledge'],selection:[]});
    return {dir,editorId};
  }
  async function bind(target,owner=agent){
    remote.bind(owner,target.editorId);
    const [project]=(await remote.knowledgeWorkspaceProjects(owner)).projects;
    return {projectHandle:project.projectHandle,bindingVersion:project.bindingVersion};
  }
  const execute=(name,args,owner=agent)=>tools.get(name).execute(args,{name,arguments:args,agent:owner,callId:randomUUID(),signal:new AbortController().signal});
  const setAllowWrites=value=>{
    config.allowWrites[Symbol.for('cosmokit.volatile.write')](value);
    listeners.get('loader/volatile-update')?.();
  };
  return {remote,agent,tools,requests,project,bind,execute,setAllowWrites};
}

async function collect(f,scope){
  const result=await f.execute('unreal_wiki_collect',{...scope,topics:['cpp'],sourcePaths:[sourcePath]});
  assert.equal(result.ok,true,JSON.stringify(result));
  const source=result.evidence.find(item=>item.path===sourcePath);
  assert.ok(source,JSON.stringify(result));
  assert.match(source.text,/RestoreLamp/);
  assert.equal(Object.hasOwn(source,'version'),false,'internal version should not be exposed to the conversation model');
  return {evidenceId:result.evidenceId,source};
}

async function stage(f,scope,marker=generatedMarker){
  const {evidenceId,source}=await collect(f,scope);
  const result=await f.execute('unreal_wiki_stage',{evidenceId,pages:[{topic:'cpp',slug:'lamp-controller',title:'照明控制',body:`## 实现入口\n\n${marker} 调用 RestoreLamp [${source.id}]。`,evidenceIds:[source.id]}]});
  assert.equal(result.ok,true,JSON.stringify(result));
  return result.draftId;
}

async function importSavedSnapshots(f,{dir,editorId},scope){
  const {projectPath:projectFile,capabilities}=f.remote.bridge.editors.get(editorId);
  capabilities.push('ue_snapshot_export_v1');
  const generation=randomUUID(),jobId=randomUUID();
  const snapshotRoot=path.join(dir,'Plugins/DSHUnrealBridge/Cache/UE/published');
  const output=path.join(snapshotRoot,'generations',generation);
  const assets=[];
  async function save({assetPath,assetClass,packageFile,dependencies=[],blueprint}){
    const packageName=assetPath.split('.')[0],fingerprint=sha1(assetPath),coverage={status:blueprint?'full':'metadata'};
    const file=`assets/${createHash('md5').update(assetPath).digest('hex')}.json`;
    const packageBytes=`Synthetic saved-package bytes for ${assetPath}`;
    const details=JSON.stringify({schemaVersion:1,projectId:projectFile,assetPath,assetClass,packageName,packageDirty:false,stale:false,
      fingerprint,coverage,dependencies,...(blueprint?{blueprint}:{})});
    await put(path.join(dir,packageFile),packageBytes);
    await put(path.join(output,file),details);
    assets.push({assetPath,assetClass,packageName,packageFile,dependencies,fingerprint,coverage,file,sha1:sha1(details),
      sourceFiles:[{path:packageFile,exists:true,sha1:sha1(packageBytes)}]});
  }
  await save({assetPath:blueprintPath,assetClass:'/Script/Engine.Blueprint',packageFile:blueprintPackage,
    blueprint:{parentClass:'/Script/Engine.Actor',eventGraphs:[{name:'EventGraph',graphKind:'EventGraph',nodes:[],
      executionLines:[{from:{nodeTitle:'Begin Play',pinName:'then'},to:{nodeTitle:'Restore',pinName:'execute'}}]}]}});
  await save({assetPath:levelPath,assetClass:'/Script/Engine.World',packageFile:'Content/Maps/WikiLab.umap',dependencies:[blueprintPath.split('.')[0]]});
  const manifest=JSON.stringify({schemaVersion:1,capability:'ue_snapshot_export_v1',generation,editorId,projectFile,projectId:projectFile,
    descriptorSha1:sha1(await readFile(projectFile)),evidenceKind:'saved_package_snapshot',capturedAt:new Date().toISOString(),
    scanComplete:true,complete:false,excluded:[{assetPath:dirtyPath,reason:'unsaved_or_dirty_package'}],assets});
  await put(path.join(output,'manifest.json'),manifest);
  await put(path.join(snapshotRoot,'editors',`${editorId}.json`),JSON.stringify({generation,editorId,manifestSha1:sha1(manifest)}));
  let calls=0;
  f.remote.bridge.knowledge=async(sessionId,request)=>{
    calls++;
    assert.equal(sessionId,f.agent.session.id);
    assert.deepEqual(request,{tool:'snapshot_export_status',arguments:{jobId}});
    return {status:'succeeded',generation,editorId,projectFile,snapshotRoot};
  };
  const result=await f.execute('unreal_knowledge',{projectHandle:scope.projectHandle,tool:'snapshot_import',arguments:{jobId}});
  assert.equal(result.status,'imported',JSON.stringify(result));
  assert.equal(result.generation,generation);
  assert.equal(calls,1);
  f.remote.bridge.knowledge=()=>assert.fail('Wiki collection and publication should use the imported snapshot');
  return generation;
}

test('Wiki model drafts require a scoped UI publication and are indexed for full text and semantic retrieval',async t=>{
  const f=await fixture(t,{embeddings:true}),target=await f.project('工程 A');
  const scope=await f.bind(target),file=path.join(target.dir,wikiPath);
  assert.equal(f.tools.has('unreal_wiki_publish'),false);
  for(const method of ['wikiReview','wikiPublish']){
    const descriptor=TYPERT.invocations.find(item=>item.method===method);
    assert.equal(descriptor?.scope.context,'agent');
  }
  const draftId=await stage(f,scope);
  await assert.rejects(stat(file),{code:'ENOENT'});
  const {draft}=await f.remote.wikiReview(f.agent,scope);
  assert.equal(draft.draftId,draftId);
  assert.equal(draft.pages[0].relativePath,wikiPath);
  assert.equal(draft.pages[0].disposition,'new');
  assert.match(draft.pages[0].markdown,/WikiDraftOnlyRadianceContent/);
  assert.match(draft.pages[0].markdown,/status: ['"]?draft['"]?/);
  assert.match(draft.pages[0].markdown,/Source\/WikiSample\/Lamp\.cpp · 第 1(?:–\d+)? 行/);
  const publish=()=>f.remote.wikiPublish(f.agent,{...scope,draftId,slug:'lamp-controller'});
  assert.equal((await publish()).disposition,'created');
  assert.equal((await f.remote.wikiReview(f.agent,scope)).draft.pages[0].published,true);
  assert.match(await readFile(file,'utf8'),/WikiDraftOnlyRadianceContent/);
  assert.equal(f.requests.length,0,'collecting, staging and publishing should be local');

  const {projectHandle}=scope;
  const {job}=await f.execute('unreal_knowledge_build',{projectHandle,requestId:randomUUID()});
  let baseStatus;
  await until(async()=>{baseStatus=await f.remote.knowledgeStatus({projectHandle,jobId:job.jobId});return ['succeeded','failed'].includes(baseStatus.job.status);});
  assert.equal(baseStatus.job.status,'succeeded',JSON.stringify(baseStatus));
  const query=(text,retrievalMode)=>f.execute('unreal_knowledge',{tool:'project_context',arguments:{query:text,retrievalMode},backend:'local'});
  const baseline=await query(generatedMarker,'base');
  const citation=baseline.memory.relevantDocs.find(hit=>hit.path===wikiPath&&hit.sourceStatus==='current');
  assert.ok(citation);
  const chunk=await f.execute('unreal_knowledge',{tool:'read_chunk',arguments:{chunkId:citation.chunkId,expectedHash:citation.sourceHash},backend:'local'});
  assert.equal(chunk.metadata.status,'draft');
  assert.match(chunk.content,/WikiDraftOnlyRadianceContent/);
  assert.equal(f.requests.length,0,'updating the base index should never call the vector provider');

  const configFingerprint=(await f.remote.embeddingStatus({projectHandle})).profile.configFingerprint;
  await f.remote.embeddingSetCredential({configFingerprint,apiKey:'fixture-key'});
  const vector=await f.remote.knowledgeAction(f.agent,{...scope,action:'build',requestId:randomUUID(),configFingerprint,roots:['ProjectKnowledge']});
  let vectorStatus;
  await until(async()=>{vectorStatus=await f.remote.embeddingStatus({projectHandle,jobId:vector.jobId});return ['succeeded','failed'].includes(vectorStatus.job.status);});
  assert.equal(vectorStatus.job.status,'succeeded',JSON.stringify(vectorStatus));
  const semantic=await query(paraphrase,'auto');
  assert.equal(semantic.retrievalMode,'hybrid',JSON.stringify(semantic));
  assert.ok(semantic.memory.relevantDocs.some(hit=>hit.path===wikiPath&&hit.channels.includes('vector')));
  assert.equal(semantic.retrieval.documentEmbeddingRequests,0);
  assert.deepEqual(f.requests.at(-1).input,[paraphrase]);
});

test('Wiki publication protects changed evidence, handcrafted pages and conversation binding',async t=>{
  const f=await fixture(t),a=await f.project('工程 A'),b=await f.project('工程 B');
  const scope=await f.bind(a),file=path.join(a.dir,wikiPath),source=path.join(a.dir,sourcePath);
  let draftId=await stage(f,scope);
  const publish=(using=scope,owner=f.agent)=>f.remote.wikiPublish(owner,{...using,draftId,slug:'lamp-controller'});

  const peer={session:{id:randomUUID()}};
  const peerScope=await f.bind(a,peer);
  assert.equal((await f.remote.wikiReview(peer,peerScope)).draft,null);
  await assert.rejects(publish(peerScope,peer));
  f.setAllowWrites(false);
  await assert.rejects(publish(),{code:'READ_ONLY'});
  await assert.rejects(stat(file),{code:'ENOENT'});
  f.setAllowWrites(true);

  await writeFile(source,'namespace WikiSample { int RestoreLamp(){ return 2; } }\n');
  await assert.rejects(publish(),{code:'WIKI_SOURCE_CHANGED'});
  await assert.rejects(stat(file),{code:'ENOENT'});

  draftId=await stage(f,scope);
  await publish();
  draftId=await stage(f,scope,'ProposedRegeneratedContent');
  const refresh=(await f.remote.wikiReview(f.agent,scope)).draft.pages[0];
  assert.equal(refresh.disposition,'update');
  assert.match(refresh.previousMarkdown,/WikiDraftOnlyRadianceContent/);
  assert.equal((await publish()).disposition,'updated');
  assert.match(await readFile(file,'utf8'),/ProposedRegeneratedContent/);

  draftId=await stage(f,scope,'ProposedSecondUpdate');
  const manual='# Manually maintained note\nDo not replace this file.\n';
  await writeFile(file,manual);
  await assert.rejects(publish(),{code:'WIKI_TARGET_CHANGED'});
  assert.equal(await readFile(file,'utf8'),manual);

  const otherScope=await f.bind(b);
  assert.equal((await f.remote.wikiReview(f.agent,otherScope)).draft,null);
  await assert.rejects(publish());
  await assert.rejects(stat(path.join(b.dir,wikiPath)),{code:'ENOENT'});
});

test('Wiki cites imported Blueprint and level relationships and blocks a changed asset at publication',async t=>{
  const f=await fixture(t),target=await f.project('快照工程'),scope=await f.bind(target);
  const generation=await importSavedSnapshots(f,target,scope);
  f.remote.bridge.editors.delete(target.editorId);

  const evidence=await f.execute('unreal_wiki_collect',{...scope,topics:['blueprints','levels'],assetPaths:[blueprintPath,levelPath,dirtyPath]});
  assert.equal(evidence.ok,true,JSON.stringify(evidence));
  assert.equal(evidence.coverage.snapshot.generation,generation);
  assert.equal(evidence.coverage.snapshot.liveState,'not_verified');
  assert.equal(evidence.coverage.snapshot.excludedCount,1);
  assert.ok(evidence.warnings.some(warning=>warning.includes(dirtyPath)&&warning.includes('未保存')));
  const blueprint=evidence.evidence.find(item=>item.path===blueprintPath);
  const level=evidence.evidence.find(item=>item.path===levelPath);
  assert.equal(blueprint.section,'blueprint');
  assert.equal(blueprint.graph,'EventGraph');
  assert.match(blueprint.text,/Begin Play\.then -> Restore\.execute/);
  assert.equal(level.section,'package');
  assert.match(level.text,/staticProjectPackageDependencies: \/Game\/UI\/BP_Lamp/);

  const staged=await f.execute('unreal_wiki_stage',{evidenceId:evidence.evidenceId,pages:[
    {topic:'blueprints',slug:'lamp',title:'蓝图灯光',body:`静态事件图含恢复连接 [${blueprint.id}]。`,evidenceIds:[blueprint.id]},
    {topic:'levels',slug:'lab',title:'实验室关卡',body:`已保存关卡依赖灯光蓝图包 [${level.id}]。`,evidenceIds:[level.id]},
  ]});
  assert.equal(staged.ok,true,JSON.stringify(staged));
  const publish=slug=>f.remote.wikiPublish(f.agent,{...scope,draftId:staged.draftId,slug});
  assert.equal((await publish('lab')).disposition,'created');
  const directory=path.join(target.dir,'ProjectKnowledge/GeneratedWiki');
  assert.match(await readFile(path.join(directory,'levels-lab.md'),'utf8'),/\/Game\/Maps\/WikiLab\.WikiLab · package/);
  await writeFile(path.join(target.dir,blueprintPackage),'Package changed after staging');
  await assert.rejects(publish('lamp'),{code:'WIKI_SOURCE_CHANGED'});
  await assert.rejects(stat(path.join(directory,'blueprints-lamp.md')),{code:'ENOENT'});
});
