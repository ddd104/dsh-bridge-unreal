import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,stat,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {apply,Config} from '../src/index.mjs';
import {TYPERT} from '../src/remote.mjs';
import {put,until} from './helpers/retrieval-fixture.mjs';

const sourcePath='Source/WikiLab/Lamp.cpp';
const generatedRoot='ProjectKnowledge/GeneratedWiki';
const privateDiagnostic='Bearer sample-key-should-not-enter-job-error';
const modelInfos=[
  {provider:'primary',id:'text-1',name:'Fast text',inputModalities:['text']},
  {provider:'alternate',id:'text-2',name:'Selected text',inputModalities:['text','image'],defaultMaxTokens:32768,
    reasoning:{defaultEffort:'high',efforts:[{id:'off',name:'Off'},{id:'high',name:'High'}]}},
  {provider:'alternate',id:'image-only',name:'Image only',inputModalities:['image']},
];
const allTopics=['overview','cpp','blueprints','levels','assets','design','rules','team'];

const requestedTopics=options=>JSON.parse(options.messages[0].content[0].text).topics.map(topic=>topic.id);

async function* writeTopics(topics) {
  const pages=topics.map(topic=>({topic,title:`主题 ${topic}`,body:`工程范围 [e1]。`,evidenceIds:['e1']}));
  yield {type:'text-delta',index:0,text:JSON.stringify({pages})};
  yield {type:'finish',reason:{kind:'stop'}};
}

async function* truncateDraft() {
  yield {type:'text-delta',index:0,text:'{"pages":['};
  yield {type:'finish',reason:{kind:'max-tokens'}};
}

function draftText(marker) {
  return JSON.stringify({pages:[{topic:'cpp',title:'灯光系统',body:`${marker} 调用 RestoreLamp。[e2]`,evidenceIds:['e2']}]});
}

async function* writeDraft(marker) {
  const text=draftText(marker);
  yield {type:'block-start',index:0,blockType:'reasoning'};
  yield {type:'reasoning-delta',index:0,text:'Reasoning does not belong to Wiki content.'};
  yield {type:'block-end',index:0,block:{type:'reasoning',text:'Reasoning does not belong to Wiki content.'}};
  yield {type:'block-start',index:1,blockType:'text'};
  yield {type:'text-delta',index:1,text:text.slice(0,34)};
  yield {type:'text-delta',index:1,text:text.slice(34)};
  yield {type:'block-end',index:1,block:{type:'text',text}};
  yield {type:'usage',usage:{inputTokens:12,outputTokens:8}};
  yield {type:'finish',reason:{kind:'stop'}};
}

async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'DSH Wiki automatic '));
  const scripts=[],requests=[],preparations=[],tools=new Map(),disposers=[];
  let remote;
  t.after(async()=>{
    for(const dispose of disposers.reverse())await dispose?.();
    await rm(root,{recursive:true,force:true});
  });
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
  const llm={
    listProviders:()=>[
      {id:'primary',name:'Primary'},
      {id:'alternate',name:'Alternate'},
      {id:'unavailable',name:'Unavailable'},
    ],
    async listModels(provider){
      if(provider==='unavailable') throw new Error(privateDiagnostic);
      return modelInfos.filter(item=>item.provider===provider);
    },
    async resolveModelInfo(provider,id){return modelInfos.find(item=>item.provider===provider&&item.id===id);},
    async prepareCall({provider,model,...controls},signal,configure){
      preparations.push({route:{provider,model,...controls},configure});
      const info=await llm.resolveModelInfo(provider,model);
      signal?.throwIfAborted();
      const config={provider,model,...(configure?configure(controls,info):controls)};
      config.maxTokens??=info?.defaultMaxTokens;
      config.reasoningEffort??=info?.reasoning?.defaultEffort;
      return {config,stream:options=>llm.stream({...config,...options})};
    },
    async *stream(options){
      requests.push(options);
      const respond=scripts.shift();
      assert.ok(respond,'Unexpected extra model call');
      yield* respond(options);
    },
  };
  const ctx={
    get:name=>({fs,llm})[name],
    tools:{register:tool=>tools.set(tool.name,tool)},systemPrompt:{section(){}},typert:{register(){}},
    provide:(name,value)=>{if(name==='unrealBridge') remote=value;},
    effect:factory=>disposers.push(factory()),
  };
  await apply(ctx,Config({port:0,stateDir:path.join(root,'state'),requireApproval:false}));
  const agent={session:{id:randomUUID()},followup(){assert.fail('A Wiki job must not add a chat turn');}};
  async function project(name,num){
    const dir=path.join(root,name),projectPath=path.join(dir,`${name}.uproject`),editorId=randomUUID();
    await put(projectPath,JSON.stringify({FileVersion:3,Modules:[{Name:'WikiLab',Type:'Runtime'}]}));
    await put(path.join(dir,sourcePath),`namespace WikiLab { int RestoreLamp(){ return ${num}; } }\n`);
    remote.bridge.editors.set(editorId,{editorId,project:name,projectPath,capabilities:['project_knowledge'],selection:[]});
    return {dir,editorId};
  }
  async function bind(target,owner=agent){
    remote.bind(owner,target.editorId);
    const [projectInfo]=(await remote.knowledgeWorkspaceProjects(owner)).projects;
    return {projectHandle:projectInfo.projectHandle,bindingVersion:projectInfo.bindingVersion};
  }
  const model=async(scope,id='text-2')=>{
    const {models}=await remote.wikiModels(agent,scope);
    return models.find(item=>item.model===id).id;
  };
  const start=(scope,modelId,requestId=randomUUID())=>remote.wikiGenerate(agent,{...scope,requestId,modelId,topics:['cpp'],sourcePaths:[sourcePath],focus:'RestoreLamp'});
  const finish=async(scope,jobId)=>{
    let update;
    await until(async()=>{
      update=(await remote.wikiStatus(agent,{...scope,jobId})).job;
      return update&&update.status!=='running';
    });
    return update;
  };
  return {remote,agent,tools,requests,preparations,scripts,project,bind,model,start,finish};
}

test('Wiki settings enumerate available text models and one click runs the selected model and stages a draft',async t=>{
  const f=await fixture(t),target=await f.project('工程',17),scope=await f.bind(target);
  for(const method of ['wikiModels','wikiGenerate','wikiStatus','wikiCancel']){
    assert.equal(TYPERT.invocations.find(item=>item.method===method)?.scope.context,'agent');
  }
  assert.equal(f.tools.has('unreal_wiki_generate'),false,'generation is a UI action');
  const catalog=await f.remote.wikiModels(f.agent,scope);
  assert.deepEqual(catalog.models.map(({provider,model})=>[provider,model]).sort(),[['alternate','text-2'],['primary','text-1']]);
  assert.doesNotMatch(JSON.stringify(catalog),/sample-key/);
  const modelId=catalog.models.find(item=>item.model==='text-2').id;
  f.scripts.push(()=>writeDraft('自动生成草稿'));
  const requestId=randomUUID(),{job}=await f.start(scope,modelId,requestId);
  assert.equal(job.jobId,requestId);
  const finished=await f.finish(scope,job.jobId);
  assert.equal(finished.status,'succeeded',JSON.stringify(finished));
  assert.equal((await f.start(scope,modelId,requestId)).job.status,'succeeded');
  await assert.rejects(f.remote.wikiGenerate(f.agent,{...scope,modelId,requestId,topics:['team']}),{code:'WIKI_REQUEST_CONFLICT'});
  assert.equal(f.requests.length,1,'the same request must not trigger a second model call');
  const [request]=f.requests;
  assert.equal(request.provider,'alternate');
  assert.equal(request.model,'text-2');
  assert.equal(request.maxTokens,32768);
  assert.equal(request.reasoningEffort,'high');
  assert.deepEqual(f.preparations,[{route:{provider:'alternate',model:'text-2'},configure:undefined}]);
  assert.match(JSON.stringify(request.messages),/RestoreLamp/);
  assert.match(JSON.stringify(request.messages),/return 17/);
  assert.ok(!request.tools?.length,'the completion must have no project tools');
  const {draft}=await f.remote.wikiReview(f.agent,scope);
  assert.match(draft.pages[0].relativePath,/^ProjectKnowledge\/GeneratedWiki\/cpp-[a-z0-9-]+\.md$/);
  assert.match(draft.pages[0].markdown,/自动生成草稿.*RestoreLamp.*\[e2\]/);
  assert.match(draft.pages[0].markdown,/Source\/WikiLab\/Lamp\.cpp · 第 1(?:–\d+)? 行/);
  assert.doesNotMatch(draft.pages[0].markdown,/Reasoning does not belong/);
  const file=path.join(target.dir,draft.pages[0].relativePath);
  await assert.rejects(stat(file),{code:'ENOENT'});
  await f.remote.wikiPublish(f.agent,{...scope,draftId:draft.draftId,slug:draft.pages[0].slug});
  assert.match(await readFile(file,'utf8'),/自动生成草稿/);
});

test('one click recovers a truncated topic group and stages a complete eight-topic Wiki',async t=>{
  const f=await fixture(t),target=await f.project('全量工程',1),scope=await f.bind(target),modelId=await f.model(scope);
  const requested=[],completed=[];
  const respond=async function*(options) {
    const topics=requestedTopics(options);
    requested.push(topics);
    if(requested.length<=2) yield* truncateDraft();
    else {completed.push(...topics);yield* writeTopics(topics);}
  };
  f.scripts.push(...Array.from({length:allTopics.length*2},()=>respond));
  const {job}=await f.remote.wikiGenerate(f.agent,{...scope,modelId,requestId:randomUUID(),topics:allTopics});
  const complete=await f.finish(scope,job.jobId);
  assert.equal(complete.status,'succeeded',JSON.stringify(complete));
  assert.equal(complete.completedTopics,allTopics.length);
  assert.equal(complete.totalTopics,allTopics.length);
  assert.deepEqual(requested[0],allTopics,'try all requested topics with the selected model budget');
  assert.ok(requested[1].length<requested[0].length,'split the group that was truncated');
  assert.ok(requested[2].length<requested[1].length,'split an incomplete subgroup again');
  assert.deepEqual(completed,allTopics);
  for(const request of f.requests) {
    assert.equal(request.provider,'alternate');
    assert.equal(request.model,'text-2');
    assert.equal(request.reasoningEffort,'high');
    assert.equal(request.maxTokens,32768);
  }
  const {draft}=await f.remote.wikiReview(f.agent,scope);
  assert.deepEqual(draft.pages.map(page=>page.topic),allTopics);
  await assert.rejects(stat(path.join(target.dir,generatedRoot)),{code:'ENOENT'});
});

test('generation sends every collected source and stages model output longer than the old Wiki limits',async t=>{
  const f=await fixture(t),target=await f.project('长文档工程',17),scope=await f.bind(target),modelId=await f.model(scope);
  const sourcePaths=Array.from({length:12},(_,index)=>`Source/WikiLab/Section${index}.cpp`);
  for(const [index,file] of sourcePaths.entries()){
    const lines=Array.from({length:4},(_,line)=>`// Section${index} line ${line} ${'documented source '.repeat(15)}`);
    await put(path.join(target.dir,file),lines.join('\n'));
  }
  const body='The project modules expose the documented source entry points. '.repeat(2400)+'[e1]';
  f.scripts.push(async function*(options){
    const payload=JSON.parse(options.messages[0].content[0].text);
    assert.ok(JSON.stringify(payload.evidence).length>12000);
    assert.deepEqual(sourcePaths.filter(file=>!payload.evidence.some(item=>item.path===file)),[]);
    yield {type:'text-delta',index:0,text:JSON.stringify({pages:[{topic:'cpp',title:'系统文档',body,evidenceIds:['e1']}]})};
    yield {type:'finish',reason:{kind:'stop'}};
  });
  const request={...scope,modelId,topics:['cpp'],sourcePaths};
  const {job}=await f.remote.wikiGenerate(f.agent,{...request,requestId:randomUUID()});
  const complete=await f.finish(scope,job.jobId);
  assert.equal(complete.status,'succeeded',JSON.stringify(complete));
  assert.equal(f.requests.length,1);
  const {draft}=await f.remote.wikiReview(f.agent,scope);
  const [page]=draft.pages;
  assert.ok(page.markdown.includes(body),'retain all generated Markdown without an extra Wiki length cap');
  await f.remote.wikiPublish(f.agent,{...scope,draftId:draft.draftId,slug:page.slug});
  assert.ok((await readFile(path.join(target.dir,page.relativePath),'utf8')).includes(body));

  f.scripts.push(()=>writeDraft('重新生成的内容'));
  const regenerated=(await f.remote.wikiGenerate(f.agent,{...request,requestId:randomUUID()})).job;
  assert.equal((await f.finish(scope,regenerated.jobId)).status,'succeeded');
  const updated=(await f.remote.wikiReview(f.agent,scope)).draft.pages[0];
  assert.equal(updated.relativePath,page.relativePath);
  assert.equal(updated.disposition,'update');
  assert.ok(updated.previousMarkdown.includes(body),'a large auto-generated page remains eligible for review and replacement');
});

test('a native DSH context limit is reported without hiding evidence or retrying against a guessed input cap',async t=>{
  const f=await fixture(t),scope=await f.bind(await f.project('上下文受限工程',17)),modelId=await f.model(scope);
  f.scripts.push(async function*(){
    yield {type:'finish',reason:{kind:'error',failure:{code:'CONTEXT_WINDOW_EXCEEDED',message:privateDiagnostic}}};
  });
  const {job}=await f.start(scope,modelId);
  const result=await f.finish(scope,job.jobId);
  assert.equal(result.status,'failed');
  assert.equal(result.error.code,'WIKI_MODEL_CONTEXT_EXCEEDED');
  assert.doesNotMatch(result.error.message,/sample-key/);
  assert.equal(f.requests.length,1);
  assert.equal((await f.remote.wikiReview(f.agent,scope)).draft,null);
});

test('a repeatedly truncated single-topic response preserves the previous draft',async t=>{
  const f=await fixture(t),target=await f.project('原有工程',1),scope=await f.bind(target),modelId=await f.model(scope);
  f.scripts.push(()=>writeDraft('保留的草稿'),truncateDraft,truncateDraft);
  assert.equal((await f.finish(scope,(await f.start(scope,modelId)).job.jobId)).status,'succeeded');
  const original=(await f.remote.wikiReview(f.agent,scope)).draft;
  const failed=await f.finish(scope,(await f.start(scope,modelId)).job.jobId);
  assert.equal(failed.status,'failed',JSON.stringify(failed));
  assert.equal(f.requests.length,3,'retry the truncated single-topic request once');
  assert.deepEqual(f.requests.slice(1).map(requestedTopics),[['cpp'],['cpp']]);
  assert.equal((await f.remote.wikiReview(f.agent,scope)).draft.draftId,original.draftId);
  await assert.rejects(stat(path.join(target.dir,generatedRoot)),{code:'ENOENT'});
});

test('failed output and a cancelled Wiki job do not replace the previous draft',async t=>{
  const f=await fixture(t),scope=await f.bind(await f.project('工程',1)),modelId=await f.model(scope);
  f.scripts.push(()=>writeDraft('保留的草稿'));
  const first=(await f.start(scope,modelId)).job;
  assert.equal((await f.finish(scope,first.jobId)).status,'succeeded');
  const original=(await f.remote.wikiReview(f.agent,scope)).draft;

  f.scripts.push(async function*(){
    yield {type:'text-delta',index:0,text:privateDiagnostic};
    yield {type:'finish',reason:{kind:'error',failure:{code:'fixture_failure',message:privateDiagnostic}}};
  });
  const failed=await f.finish(scope,(await f.start(scope,modelId)).job.jobId);
  assert.equal(failed.status,'failed');
  assert.ok(failed.error);
  assert.doesNotMatch(JSON.stringify(failed),/sample-key/);

  f.scripts.push(async function*(){
    yield {type:'text-delta',index:0,text:'{"pages":[{"slug":"broken"}]}'};
    yield {type:'finish',reason:{kind:'stop'}};
  });
  const malformed=await f.finish(scope,(await f.start(scope,modelId)).job.jobId);
  assert.equal(malformed.status,'failed');
  assert.ok(malformed.error);

  f.scripts.push(async function*(options){
    await delay(60000,undefined,{signal:options.signal});
    yield* writeDraft('unexpected');
  });
  const {job}=await f.start(scope,modelId);
  await until(()=>f.requests.length===4);
  await f.remote.wikiCancel(f.agent,{...scope,jobId:job.jobId});
  assert.equal((await f.finish(scope,job.jobId)).status,'cancelled');
  assert.equal(f.requests.at(-1).signal.aborted,true);
  assert.equal((await f.remote.wikiReview(f.agent,scope)).draft.draftId,original.draftId);
});

test('switching UE bindings cancels generation and keeps the next project isolated',async t=>{
  const f=await fixture(t),first=await f.project('工程 A',2),second=await f.project('工程 B',35),firstScope=await f.bind(first);
  const modelId=await f.model(firstScope);
  f.scripts.push(async function*(options){
    await delay(60000,undefined,{signal:options.signal});
    yield* writeDraft('unexpected');
  });
  const {job}=await f.start(firstScope,modelId);
  await until(()=>f.requests.length===1);
  const secondScope=await f.bind(second);
  await until(()=>f.requests[0].signal.aborted);
  await assert.rejects(f.remote.wikiStatus(f.agent,{...firstScope,jobId:job.jobId}));
  assert.equal((await f.remote.wikiStatus(f.agent,secondScope)).job,null);
  assert.equal((await f.remote.wikiReview(f.agent,secondScope)).draft,null);
  f.scripts.push(()=>writeDraft('新工程草稿'));
  const newJob=(await f.start(secondScope,modelId)).job;
  assert.equal((await f.finish(secondScope,newJob.jobId)).status,'succeeded');
  assert.match(JSON.stringify(f.requests[1].messages),/return 35/);
  assert.doesNotMatch(JSON.stringify(f.requests[1].messages),/return 2;/);
  await assert.rejects(stat(path.join(first.dir,generatedRoot)),{code:'ENOENT'});
});

async function* architectureResponse(options) {
  const request=JSON.parse(options.messages[0].content[0].text),item=request.evidence[0];
  yield {type:'text-delta',text:JSON.stringify({pages:[{topic:request.topics[0].id,title:'职责说明',body:`## 功能归属\n\n| 功能 | 实现入口 | 证据 |\n|---|---|---|\n| 照明恢复 | ${item.path} | [${item.id}] |`,evidenceIds:[item.id]}]})};
  yield {type:'finish',reason:{kind:'stop'}};
}

test('full architecture runs through the worker, preserves partial pages and resumes completed batches',async t=>{
  const f=await fixture(t),target=await f.project('架构工程',17),scope=await f.bind(target),modelId=await f.model(scope);
  await put(path.join(target.dir,'Source/Second/Second.h'),'class USecondOwner { void Start(); };');
  f.scripts.push(architectureResponse,architectureResponse,async function*(){throw Error('fixture model outage');});
  const start=()=>f.remote.wikiGenerate(f.agent,{...scope,modelId,requestId:randomUUID(),mode:'architecture',topics:['overview','cpp']});
  const first=await f.finish(scope,(await start()).job.jobId);
  assert.equal(first.status,'failed',JSON.stringify(first));
  assert.equal(first.partial,true,JSON.stringify(first));
  assert.equal((await f.remote.wikiReview(f.agent,scope)).draft.coverage.partial,true);
  f.scripts.push(...Array.from({length:20},()=>architectureResponse));
  const second=await f.finish(scope,(await start()).job.jobId);
  assert.equal(second.status,'succeeded',JSON.stringify(second));
  assert.ok(second.reusedUnits>=2);
  const {draft}=await f.remote.wikiReview(f.agent,scope);
  assert.equal(draft.pages.length,5);
  const modulePage=draft.pages.find(page=>page.title.startsWith('WikiLab：'));
  assert.ok(modulePage);
  await f.remote.wikiPublish(f.agent,{...scope,draftId:draft.draftId,slug:modulePage.slug});
  assert.match(await readFile(path.join(target.dir,modulePage.relativePath),'utf8'),/功能归属/);
  const unsaved=draft.pages.find(page=>page.title.startsWith('Second：'));
  await put(path.join(target.dir,'Source/Second/Second.h'),'class Changed {};');
  await assert.rejects(f.remote.wikiPublish(f.agent,{...scope,draftId:draft.draftId,slug:unsaved.slug}),{code:'WIKI_SOURCE_CHANGED'});
});

test('incremental update survives a new service, skips unchanged pages and handles edits, additions, removals and manual content',async t=>{
  const f=await fixture(t),target=await f.project('增量工程',17),scope=await f.bind(target),modelId=await f.model(scope);
  await put(path.join(target.dir,'Source/Second/Second.h'),'class USecondOwner { void Start(); };');
  const response=async function*(options){
    const payload=JSON.parse(options.messages[0].content[0].text),row=payload.evidence[0];
    const body=`## 功能归属\n${row.path} 承担入口 ${row.text.includes('Changed')?'Changed':'Start'} [${row.id}]。`;
    yield {type:'text-delta',text:JSON.stringify({pages:[{topic:payload.topics[0].id,title:'职责说明',body,summary:body}]})};
    yield {type:'finish',reason:{kind:'stop'}};
  };
  f.scripts.push(...Array.from({length:30},()=>response));
  const start=(client,binding,id,incremental)=>client.remote.wikiGenerate(client.agent,{...binding,modelId:id,requestId:randomUUID(),mode:'architecture',topics:['overview','cpp'],...(incremental?{incremental:true}:{})});
  assert.equal((await f.finish(scope,(await start(f,scope,modelId)).job.jobId)).status,'succeeded');
  let {draft}=await f.remote.wikiReview(f.agent,scope);
  for(const page of draft.pages) await f.remote.wikiPublish(f.agent,{...scope,draftId:draft.draftId,slug:page.slug});
  const second=draft.pages.find(page=>page.title.startsWith('Second：'));
  const overview=draft.pages.find(page=>page.slug==='architecture-overview');
  const original=await readFile(path.join(target.dir,second.relativePath),'utf8');

  const reopened=await fixture(t);
  reopened.remote.bridge.editors.set(target.editorId,f.remote.bridge.editors.get(target.editorId));
  const nextScope=await reopened.bind(target),nextModel=await reopened.model(nextScope);
  const unchanged=await reopened.finish(nextScope,(await start(reopened,nextScope,nextModel,true)).job.jobId);
  assert.equal(unchanged.status,'succeeded',JSON.stringify(unchanged));
  assert.equal(unchanged.modelCalls,0);assert.equal(reopened.requests.length,0);
  assert.equal(unchanged.changedPages,0);assert.equal(unchanged.unchangedPages,5);
  assert.equal((await reopened.remote.wikiReview(reopened.agent,nextScope)).draft.pages.length,0);

  await unlink(path.join(target.dir,second.relativePath));
  const missing=await reopened.finish(nextScope,(await start(reopened,nextScope,nextModel,true)).job.jobId);
  assert.equal(missing.modelCalls,0);assert.equal(missing.changedPages,1);
  ({draft}=await reopened.remote.wikiReview(reopened.agent,nextScope));
  assert.equal(draft.pages[0].slug,second.slug);assert.equal(draft.pages[0].disposition,'new');
  await reopened.remote.wikiPublish(reopened.agent,{...nextScope,draftId:draft.draftId,slug:second.slug});

  await put(path.join(target.dir,sourcePath),'namespace WikiLab { int Changed(){ return 18; } }');
  reopened.scripts.push(...Array.from({length:30},()=>response));
  const changed=await reopened.finish(nextScope,(await start(reopened,nextScope,nextModel,true)).job.jobId);
  assert.equal(changed.status,'succeeded',JSON.stringify(changed));
  assert.equal(changed.modelCalls,2,'only changed module and its overview call the model');
  ({draft}=await reopened.remote.wikiReview(reopened.agent,nextScope));
  assert.ok(draft.pages.some(page=>page.title.startsWith('WikiLab：')));
  assert.ok(draft.pages.every(page=>!page.title.startsWith('Second：')));
  assert.equal(await readFile(path.join(target.dir,second.relativePath),'utf8'),original);
  for(const page of draft.pages) await reopened.remote.wikiPublish(reopened.agent,{...nextScope,draftId:draft.draftId,slug:page.slug});

  await put(path.join(target.dir,'Source/AAAAdded/Added.h'),'class UAddedOwner { void Start(); };');
  const added=await reopened.finish(nextScope,(await start(reopened,nextScope,nextModel,true)).job.jobId);
  assert.equal(added.status,'succeeded',JSON.stringify(added));assert.equal(added.modelCalls,2);
  ({draft}=await reopened.remote.wikiReview(reopened.agent,nextScope));
  assert.ok(draft.pages.some(page=>page.title.startsWith('AAAAdded：')));
  assert.ok(draft.pages.every(page=>!page.title.startsWith('Second：')&&!page.title.startsWith('WikiLab：')),'global evidence renumbering must not dirty existing pages');
  for(const page of draft.pages) await reopened.remote.wikiPublish(reopened.agent,{...nextScope,draftId:draft.draftId,slug:page.slug});

  await unlink(path.join(target.dir,'Source/Second/Second.h'));
  const removed=await reopened.finish(nextScope,(await start(reopened,nextScope,nextModel,true)).job.jobId);
  assert.equal(removed.status,'succeeded',JSON.stringify(removed));
  ({draft}=await reopened.remote.wikiReview(reopened.agent,nextScope));
  const retired=draft.pages.find(page=>page.slug===second.slug);
  assert.match(retired.markdown,/可能已移除或改名/);assert.equal(retired.disposition,'update');
  assert.equal(await readFile(path.join(target.dir,second.relativePath),'utf8'),original,'no automatic page writes');

  const manual=overview;
  await put(path.join(target.dir,manual.relativePath),'# 人工维护的架构\n保留本段。');
  const protectedJob=await reopened.finish(nextScope,(await start(reopened,nextScope,nextModel,true)).job.jobId);
  assert.equal(protectedJob.status,'succeeded');assert.equal(protectedJob.modelCalls,0);
  ({draft}=await reopened.remote.wikiReview(reopened.agent,nextScope));
  assert.equal(draft.pages.find(page=>page.slug===manual.slug).disposition,'protected');
  await assert.rejects(reopened.remote.wikiPublish(reopened.agent,{...nextScope,draftId:draft.draftId,slug:manual.slug}),{code:'WIKI_TARGET_PROTECTED'});
  assert.match(await readFile(path.join(target.dir,manual.relativePath),'utf8'),/人工维护/);
});

test('saving an architecture page verifies uncited inputs that contributed to its generation',async t=>{
  const f=await fixture(t),target=await f.project('来源校验工程',17),scope=await f.bind(target),modelId=await f.model(scope);
  const additional=path.join(target.dir,'Source/WikiLab/Other.cpp');
  await put(additional,'class UOtherInput { void Start(); };');
  f.scripts.push(...Array.from({length:10},()=>architectureResponse));
  const {job}=await f.remote.wikiGenerate(f.agent,{...scope,modelId,requestId:randomUUID(),mode:'architecture',topics:['cpp']});
  assert.equal((await f.finish(scope,job.jobId)).status,'succeeded');
  const {draft}=await f.remote.wikiReview(f.agent,scope),page=draft.pages.find(page=>page.title.startsWith('WikiLab：'));
  assert.ok(page.sources.every(row=>row.path!=='Source/WikiLab/Other.cpp'));
  await put(additional,'class UChangedInput {};');
  await assert.rejects(f.remote.wikiPublish(f.agent,{...scope,draftId:draft.draftId,slug:page.slug}),{code:'WIKI_SOURCE_CHANGED'});
});
