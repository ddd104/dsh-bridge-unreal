import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,symlink,mkdir,readFile} from 'node:fs/promises';
import {put} from './helpers/retrieval-fixture.mjs';
import {collectArchitectureEvidence,verifyArchitectureEvidence} from '../src/wiki-architecture-evidence.mjs';
import {generateArchitectureWiki,splitArchitectureNotes} from '../src/wiki-architecture-generation.mjs';
import {WikiGenerationCache} from '../src/wiki-cache.mjs';
import {WikiService} from '../src/wiki-service.mjs';

async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'Wiki architecture '));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const projectRoot=path.join(root,'Project'),projectFile=path.join(projectRoot,'Demo.uproject');
  await put(projectFile,'{"Modules":[{"Name":"Demo","Type":"Runtime"}]}');
  return {root,project:{projectRoot,projectFile},write:(file,body)=>put(path.join(projectRoot,file),body)};
}

test('architecture inventory covers all owners and declarations beyond file headers, without templates or secrets',async t=>{
  const f=await fixture(t);
  for(let index=0;index<18;index++) {
    await f.write(`Plugins/Feature${index}/Source/Feature${index}/Public/Feature.h`,`${'// banner\n'.repeat(60)}UCLASS()\nclass UFeature${index} : public UWorldSubsystem {\npublic:\n void StartRendering();\n};\n// API_KEY=never-disclose\n`);
  }
  await f.write('Script/Road/RoadPolicy.as','class URoadPolicy : URoadPolicyBase {\n UFUNCTION(BlueprintOverride)\n void ApplyFrame() {}\n}');
  await f.write('Config/DefaultGame.ini','[/Script/Render.RenderSetting]\n+PolicyClasses=/Script/Angelscript.RoadPolicy\nPassword=never-disclose\n[Service]\nURL=https://private.invalid\n');
  await f.write('ProjectKnowledge/systems/road.md',`${'# Intro\n'}${'background\n'.repeat(80)}URoadPolicy implements road display policy.\n`);
  await f.write('Plugins/Unused/Templates/Source/Sample/Sample.cpp','void WrongTemplate() {}');
  await f.write('Plugins/Feature0/Source/ThirdParty/Vendor.h','class WrongVendor {};');
  await f.write('ProjectKnowledge/GeneratedWiki/old.md','Generated facts must never become evidence');
  await f.write('Plugins/Feature0/Feature.uplugin','{"Modules":[{"Name":"Feature0","Type":"Runtime"},],"Description":"literal ,] text"}');
  const outside=path.join(f.root,'Outside');await mkdir(outside);await put(path.join(outside,'Private.h'),'class WrongExternal {};');
  await symlink(outside,path.join(f.project.projectRoot,'Source'),'junction');
  const result=await collectArchitectureEvidence({project:f.project});
  assert.equal(result.coverage.modules,19);
  assert.equal(result.coverage.discoveryTruncated,false);
  assert.ok(result.groups.every(group=>group.evidenceIds.length));
  assert.match(JSON.stringify(result.evidence),/StartRendering/);
  assert.match(JSON.stringify(result.evidence),/URoadPolicy implements/);
  assert.match(JSON.stringify(result.evidence),/PolicyClasses/);
  assert.doesNotMatch(JSON.stringify(result.evidence),/never-disclose|WrongTemplate|WrongVendor|WrongExternal|Generated facts|private.invalid/);
  const late=result.evidence.find(item=>item.path.endsWith('Feature0/Public/Feature.h'));
  assert.ok(late.location.endLine>60);
  assert.equal(result.coverage.snapshot.available,false);
  assert.equal(result.coverage.complete,false);
  await verifyArchitectureEvidence({project:f.project,evidence:result.evidence});
  await f.write('Script/Road/RoadPolicy.as','class ChangedPolicy {}');
  await assert.rejects(verifyArchitectureEvidence({project:f.project,evidence:result.evidence}),{code:'WIKI_SOURCE_CHANGED'});
});

function generationBundle(rows,groups,topics=['cpp']) {
  return {evidence:rows,groups,topics,gaps:[],warnings:[],coverage:{mode:'architecture',files:rows.length,discoveredFiles:rows.length,assets:0,modules:groups.length,gaps:0,complete:true,excluded:{}}};
}
const source=(id,text='class UOwner {};')=>({id,kind:'source',path:`Source/Render/${id}.h`,text});
const moduleGroup=ids=>({key:'Source/Render',name:'Render',category:'module',topic:'cpp',files:ids.map(id=>`Source/Render/${id}.h`),evidenceIds:ids});
function architectureModel(respond) {
  const requests=[];
  const llm={prepareCall:async()=>({config:{maxTokens:32768},stream:async function*(options){
    const payload=JSON.parse(options.messages[0].content[0].text);
    requests.push(payload);
    const response=await respond(payload,requests.length);
    yield {type:'text-delta',text:JSON.stringify({pages:[{topic:payload.topics[0].id,title:'模块职责',...(typeof response==='string'?{body:response}:response)}]})};
    yield {type:'finish',reason:{kind:'stop'}};
  }})};
  return {llm,requests};
}
const generate=(llm,bundle,extras={})=>generateArchitectureWiki(llm,{provider:'test',model:'test'},{bundle,project:'Example',input:{},verify:async()=>{},...extras});

test('long model pages remain complete while the overview reads only a compact responsibility card',async()=>{
  const body=`## 渲染功能\n${'模块通过配置选择实现，入口负责协调数据与渲染。[e1]\n'.repeat(3200)}结尾功能仍然保留 [e1]。`;
  const {llm,requests}=architectureModel((payload,index)=>index===1?body:`## 框架\n功能由 Render 承担 [e1]。`);
  const pages=await generate(llm,generationBundle([source('e1')],[moduleGroup(['e1'])],['overview','cpp']));
  assert.equal(pages.find(page=>page.title.startsWith('Render：')).body,body);
  assert.equal(requests.length,2,'one module request and one overview, no repeated merging or C++ rewrite');
  assert.ok(requests[1].architectureContext[0].body.length<2000);
  assert.match(requests[1].architectureContext[0].body,/模块通过配置/);
  assert.match(pages.find(page=>page.slug==='architecture-cpp').body,/查看完整职责与功能归属/);
  assert.ok(requests.every(payload=>JSON.stringify(payload).length<40000),'all requests, including overview reduction, stay within the packing target plus envelope');
});

test('non-shrinking summaries finish without losing sections or repeated compression attempts',async()=>{
  const rows=['e1','e2','e3'].map(id=>source(id,'implementation '.repeat(1700)));
  const bodies=[];
  const {llm,requests}=architectureModel((payload,index)=>{
    assert.ok(index<30,'a non-shrinking model must not cause an unbounded merge loop');
    const id=payload.evidence[0].id;
    if(index<=3) {
      const body=`## 模块功能 ${index}\n${'完整架构职责。'.repeat(6500)}结束 ${index} [${id}]。`;
      bodies.push(body);return body;
    }
    return `## 总览部分 ${index}\n${'协作关系。'.repeat(4000)} [${id}]。`;
  });
  const pages=await generate(llm,generationBundle(rows,[moduleGroup(rows.map(row=>row.id))]));
  const module=pages.find(page=>page.title.startsWith('Render：'));
  assert.equal(module.body,bodies.map((body,index)=>body.replaceAll('[e1]',`[e${index+1}]`)).join('\n\n'));
  assert.deepEqual(module.evidenceIds,['e1','e2','e3']);
  assert.equal(requests.length,3,'long sections are composed locally without paid compression calls');
  assert.ok(pages.find(page=>page.slug==='architecture-cpp').body.length<6500);
});

test('context splitting preserves Unicode, citation boundaries, order and original notes',()=>{
  const note={title:'框架',body:('功能😀[e1]\n协作𠮷[e2]。').repeat(200),evidenceIds:['e1','e2']};
  const original=structuredClone(note),byId=new Map(['e1','e2'].map(id=>[id,source(id)]));
  for(const target of [450,600,1000,3500]) {
    const pieces=splitArchitectureNotes([note],byId,target);
    assert.ok(pieces.length>1);
    assert.equal(pieces.map(piece=>piece.body).join(''),note.body);
    assert.equal(pieces.flatMap(piece=>[...piece.body.matchAll(/\[e\d+\]/g)]).length,400);
    for(const piece of pieces) {
      assert.equal(piece.body.isWellFormed(),true);
      assert.ok(piece.evidenceIds.every(id=>note.evidenceIds.includes(id)));
    }
    assert.deepEqual(note,original);
  }
});

test('long author documents inform their owning module instead of being skipped',async()=>{
  const rows=[{...source('e1'),kind:'document',path:'ProjectKnowledge/render.md'},source('e2')];
  const groups=[{key:'render-doc',name:'渲染设计',category:'document',topic:'design',files:[rows[0].path],evidenceIds:['e1']},moduleGroup(['e2'])];
  const body=`## Render 设计\n${'业务资料说明模块职责。'.repeat(9000)}末尾配置绑定 [e1]。`;
  const {llm,requests}=architectureModel((payload,index)=>index===1?{body,summary:'Render 负责渲染，末尾配置绑定需通过注册入口 [e1]。'}:`## 功能\nRender 的入口与配置 ${payload.evidence.map(item=>`[${item.id}]`).join('')}。`);
  await generate(llm,generationBundle(rows,groups));
  const moduleContext=requests.find(payload=>payload.evidence.some(item=>item.kind==='source'));
  assert.equal(requests.length,2);
  assert.match(moduleContext.architectureContext[0].body,/末尾配置绑定需通过注册入口/);
  assert.ok(moduleContext.architectureContext[0].body.length<2000);
});

test('persistent generation cache survives reopening, ID shifts, and snapshot generation changes',async t=>{
  const f=await fixture(t),project={...f.project,projectId:'cache-test'};
  const rows=[source('e1'),{...source('e2','{"assetClass":"Blueprint"}'),kind:'asset',path:'/Game/BP.BP',version:{generation:'old',manifestSha1:'old',snapshotSha1:'content'}}];
  const groups=[moduleGroup(['e1']),{key:'assets:blueprints:/Game',name:'Blueprint',category:'asset',topic:'blueprints',files:[rows[1].path],evidenceIds:['e2']}];
  const bundle=generationBundle(rows,groups,['overview','cpp','blueprints']);
  const {llm,requests}=architectureModel(payload=>`## 功能\n${payload.evidence.map(row=>`${row.path} [${row.id}]`).join('\n')}`);
  const first=await generate(llm,bundle,{cache:new WikiGenerationCache(project)}),count=requests.length;
  const shifted=structuredClone(bundle);
  for(const row of shifted.evidence) row.id=`e${Number(row.id.slice(1))+10}`;
  for(const group of shifted.groups) group.evidenceIds=group.evidenceIds.map(id=>`e${Number(id.slice(1))+10}`);
  shifted.evidence[1].version.generation='new';shifted.evidence[1].version.manifestSha1='new';
  const second=await generate(llm,shifted,{cache:new WikiGenerationCache(project)});
  assert.equal(requests.length,count,'ID renumbering and an unchanged snapshot must not cause model requests');
  assert.equal(second.find(page=>page.title.startsWith('Render：')).body,first.find(page=>page.title.startsWith('Render：')).body.replaceAll('[e1]','[e11]'));
  shifted.evidence[1].version.snapshotSha1='changed';
  await generate(llm,shifted,{cache:new WikiGenerationCache(project)});
  assert.ok(requests.length>count);
  assert.ok(requests.slice(count).every(payload=>!payload.evidence.some(row=>row.kind==='source'&&row.text==='class UOwner {};')),'the unchanged source module should remain cached');
});

test('parallel module generation is bounded and cancellation stops the remaining queue',async()=>{
  const rows=Array.from({length:8},(_,index)=>source(`e${index+1}`));
  const groups=rows.map((row,index)=>({...moduleGroup([row.id]),key:`group-${index}`,name:`Group${index}`}));
  const control=new AbortController(),started=Promise.withResolvers();let active=0,peak=0;
  const {llm,requests}=architectureModel(async payload=>{
    peak=Math.max(peak,++active);
    if(active===3) started.resolve();
    await new Promise(resolve=>control.signal.addEventListener('abort',resolve,{once:true}));
    active--;return `功能 [${payload.evidence[0].id}]。`;
  });
  const pending=generate(llm,generationBundle(rows,groups),{signal:control.signal});
  await started.promise;control.abort();
  await assert.rejects(pending);
  assert.equal(peak,3);assert.equal(requests.length,3);
});

test('a changed referenced declaration invalidates its direct consumers but not unrelated modules',async()=>{
  const rows=[source('e1','class UProvider {};'),source('e2','class UConsumer { UProvider* Source; };'),source('e3','class UUnrelated {};')];
  const groups=rows.map((row,index)=>({...moduleGroup([row.id]),key:`group-${index}`,name:`Group${index}`}));
  const bundle=generationBundle(rows,groups),cache=new Map();
  const {llm,requests}=architectureModel(payload=>`功能 [${payload.evidence[0].id}]。`);
  await generate(llm,bundle,{cache});const count=requests.length;
  rows[0].text='class UProvider { void Changed(); };';
  await generate(llm,bundle,{cache});
  assert.equal(requests.length-count,2);
  assert.ok(requests.slice(count).every(payload=>!payload.evidence[0].text.includes('UUnrelated')));
});

test('persistent cache treats corruption as a miss, isolates projects and refuses linked paths',async t=>{
  const f=await fixture(t),project={...f.project,projectId:'cache-a'},cache=new WikiGenerationCache(project),key='c'.repeat(64);
  await cache.set(key,{body:'cached prose'});
  assert.deepEqual(await new WikiGenerationCache(project).get(key),{body:'cached prose'});
  const other=new WikiGenerationCache({...project,projectId:'cache-b'});
  await put(other.file(key),await readFile(cache.file(key)));
  assert.equal(await other.get(key),undefined);
  await put(cache.file(key),'{broken');assert.equal(await cache.get(key),undefined);
  await put(cache.file(key),'{}');assert.equal(await cache.get(key),undefined);
  const linked=new WikiGenerationCache({...project,projectId:'cache-linked'}),outside=path.join(f.root,'outside-cache');
  await mkdir(outside);await mkdir(path.dirname(linked.root),{recursive:true});await symlink(outside,linked.root,'junction');
  await assert.rejects(linked.set(key,{body:'must not write'}),{code:'KNOWLEDGE_CACHE_BOUNDARY'});
  await assert.rejects(linked.get(key),{code:'KNOWLEDGE_CACHE_BOUNDARY'});
});

test('long source labels remain reusable and a failed coverage check never poisons the cache',async()=>{
  const rows=[{...source('e1'),kind:'document',path:`ProjectKnowledge/${'a'.repeat(140)}.md`},source('e2')];
  const groups=[{key:'long-doc',name:rows[0].path,category:'document',topic:'design',files:[rows[0].path],evidenceIds:['e1']},moduleGroup(['e2'])];
  const bundle=generationBundle(rows,groups),cache=new Map();
  const {llm,requests}=architectureModel((payload,index)=>`Render 的功能 [${index===2?payload.evidence.find(row=>row.kind==='document').id:payload.evidence[0].id}]。`);
  await assert.rejects(generate(llm,bundle,{cache}),{code:'WIKI_ARCHITECTURE_COVERAGE_INVALID'});
  assert.equal(cache.size,1,'only the successful document response is reusable');
  await generate(llm,bundle,{cache});
  assert.equal(requests.length,3,'long document labels must not force another document request');
  await generate(llm,bundle,{cache});assert.equal(requests.length,3);
});

test('large citation metadata sets split along with the summary text',()=>{
  const rows=Array.from({length:600},(_,index)=>source(`e${index+1}`));
  const note={title:'完整模块关系',body:rows.map(row=>`功能 ${row.id} [${row.id}]。\n`).join(''),evidenceIds:rows.map(row=>row.id)};
  const pieces=splitArchitectureNotes([note],new Map(rows.map(row=>[row.id,row])));
  assert.ok(pieces.length>1,'metadata over the target must not bypass context splitting');
  assert.equal(pieces.map(piece=>piece.body).join(''),note.body);
  assert.deepEqual(pieces.flatMap(piece=>piece.evidenceIds),note.evidenceIds);
  assert.ok(pieces.every(piece=>piece.evidenceIds.length<note.evidenceIds.length),'each fragment must carry a reduced citation set');
});

test('full jobs stay queryable beyond two hours, remain cancellable and refresh review lifetime',async t=>{
  const hour=60*60*1000,initial=Date.now();
  t.mock.timers.enable({apis:['Date'],now:initial});
  const timeout=AbortSignal.timeout.bind(AbortSignal),timeouts=[];
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return timeout(ms);});
  const {llm}=architectureModel(()=>assert.fail('cancelled before the first model response'));
  llm.listProviders=()=>[{id:'test',name:'test'}];
  llm.listModels=async()=>[{id:'test',name:'test'}];
  const service=new WikiService({bridge:new EventEmitter(),getService:()=>llm});
  t.after(()=>service.dispose());
  const agent={session:{id:'session'}},scope={sessionId:'session',key:'project',project:{name:'Example'},verify:async()=>{},assertCurrent(){}};
  service.scope=async()=>scope;
  const ready=Promise.withResolvers();let generationSignal;
  service.architectureEvidence=async(_scope,_input,signal)=>{
    generationSignal=signal;ready.resolve();
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  const {models}=await service.models(agent,{});
  const {job}=await service.generate(agent,{requestId:'job',modelId:models[0].id,mode:'architecture'});
  await ready.promise;
  t.mock.timers.setTime(initial+3*hour);
  assert.equal((await service.generationStatus(agent,{jobId:job.jobId})).job.status,'running');
  assert.equal(generationSignal.aborted,false);
  assert.ok(timeouts.every(ms=>ms< hour),'no overall hour-long deadline is created');
  assert.equal((await service.cancelGeneration(agent,{jobId:job.jobId})).job.status,'cancelled');
  assert.equal(generationSignal.aborted,true);
  assert.equal(service.sessions.get(scope.sessionId).expiresAt,initial+5*hour);
  t.mock.timers.setTime(initial+4*hour);
  assert.equal((await service.generationStatus(agent,{})).job.status,'cancelled');
  t.mock.timers.setTime(initial+6*hour);
  await service.exclusive(scope.sessionId,async()=>assert.equal(service.session(scope),null,'publishing or collecting must not revive an expired session'));
});

test('architecture collection uses real document readers and preserves sheet and page provenance',async t=>{
  const f=await fixture(t);
  await f.write('ProjectKnowledge/signals.xls',await readFile(new URL('../unreal/DSHUnrealBridge/Tools/ProjectMemorySystem/test/fixtures/docs/ProjectKnowledge/sample.xls',import.meta.url)));
  await f.write('ProjectKnowledge/architecture.pdf',await readFile(new URL('../unreal/DSHUnrealBridge/Tools/test/fixtures/pdf/pages.pdf',import.meta.url)));
  const result=await collectArchitectureEvidence({project:f.project});
  assert.equal(result.gaps.length,0,JSON.stringify(result.gaps));
  const sheets=result.evidence.filter(item=>item.path.endsWith('.xls'));
  assert.ok(sheets.length);
  assert.ok(sheets.every(item=>item.location.sheet&&item.location.range));
  assert.match(sheets[0].text,/工作表|代表行/);
  const pdf=result.evidence.filter(item=>item.path.endsWith('.pdf'));
  assert.ok(pdf.length);
  assert.ok(pdf.every(item=>item.location.page));
  await verifyArchitectureEvidence({project:f.project,evidence:result.evidence});
});

test('one full-generation action exports and imports saved assets before collecting, and cancels only its own export',async()=>{
  const project={editorId:'editor',bindingVersion:1},calls=[];
  const knowledge={binding:()=>({editorId:'editor',version:1}),assertBinding(){},bridge:{editors:new Map([['editor',{capabilities:['ue_snapshot_export_v1']}]] )},
    snapshots:{current:async()=>({generation:'published'}),action:async({args})=>{calls.push(args);return {jobId:args.arguments.requestId,status:'succeeded'};}},
    runWorker:async data=>{assert.equal(calls.at(-1).tool,'snapshot_import');assert.equal(data.request.arguments.snapshot.generation,'published');return {warnings:[],coverage:{}};}};
  const service=new WikiService(knowledge),scope={project,sessionId:'session',verify:async()=>{}},job={};
  await service.architectureEvidence(scope,{},new AbortController().signal,job);
  assert.deepEqual(calls.map(item=>item.tool),['snapshot_export_start','snapshot_import']);
  assert.equal(calls[1].arguments.jobId,calls[0].arguments.requestId);
  calls.length=0;
  const controller=new AbortController();
  knowledge.snapshots.action=async({args})=>{calls.push(args);if(args.tool==='snapshot_export_start'){controller.abort();return {jobId:args.arguments.requestId,status:'running'};}return {status:'cancelled'};};
  await assert.rejects(service.architectureEvidence(scope,{},controller.signal,{}));
  assert.deepEqual(calls.map(item=>item.tool),['snapshot_export_start','snapshot_export_cancel']);
  assert.equal(calls[1].arguments.jobId,calls[0].arguments.requestId);
});

test('architecture plans more than twelve module pages, retains citations and reuses only unchanged inputs',async t=>{
  const f=await fixture(t);
  for(let index=0;index<14;index++) await f.write(`Source/Module${index}/Owner.h`,`class UOwner${index} {\n void Activate();\n};`);
  const bundle={...await collectArchitectureEvidence({project:f.project}),topics:['overview','cpp']};
  let calls=0;
  const llm={prepareCall:async()=>({config:{},stream:async function*(options){
    calls++;assert.match(options.system,/不写逐文件|不逐行|不要逐行/);
    const payload=JSON.parse(options.messages[0].content[0].text),item=payload.evidence[0];
    assert.ok(JSON.stringify(payload).length<80000);
    yield {type:'text-delta',text:JSON.stringify({pages:[{topic:payload.topics[0].id,title:'模块功能',body:`## 功能归属\n\n| 功能 | 承担者 | 证据 |\n|---|---|---|\n| 激活 | ${item.path} | [${item.id}] |`,evidenceIds:[item.id]}]})};
    yield {type:'finish',reason:{kind:'stop'}};
  }})};
  const cache=new Map(),model={provider:'test',model:'test'};
  const options={bundle,project:'Demo',input:{},verify:async()=>{},cache};
  const pages=await generateArchitectureWiki(llm,model,options);
  assert.equal(pages.length,17);
  assert.match(pages[0].body,/Source\/Module13|Module13/);
  const byId=new Set(bundle.evidence.map(item=>item.id));
  for(const page of pages) for(const id of page.evidenceIds) assert.ok(byId.has(id));
  const first=calls;
  assert.deepEqual(await generateArchitectureWiki(llm,model,options),pages);
  assert.equal(calls,first);
  bundle.evidence.find(item=>item.owner==='Source/Module13').version.sha256='changed';
  await generateArchitectureWiki(llm,model,options);
  assert.ok(calls>first,'changed file hashes must invalidate cached model work');
  const overview=await generateArchitectureWiki(llm,model,{...options,bundle:{...bundle,topics:['overview']}});
  assert.equal(overview.length,2);
  assert.ok(overview.every(page=>page.topic==='overview'),'unchecked topics must not produce pages rejected by staging');
});
