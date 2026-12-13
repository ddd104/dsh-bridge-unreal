import test from 'node:test';
import assert from 'node:assert/strict';
import {generateWikiPages,inspectWikiModelOutput,wikiGenerationError} from '../src/wiki-generation.mjs';

const evidence={project:'Example',topics:['cpp'],coverage:{files:3},warnings:[],evidence:[104,105,106].map(n=>({id:`e${n}`,kind:'source',path:`Source/Module/Class${n}.h`,text:`class UClass${n} {};`}))};
const input={architectureTask:'说明模块职责及功能承担者'};
const page=(body='## 功能归属\n由 UClass104 提供入口 [e104]。',extra={})=>({topic:'cpp',title:'模块职责',body,evidenceIds:['e104'],...extra});
const output=(body,extra)=>JSON.stringify({pages:[page(body,extra)]});
const inspect=text=>inspectWikiModelOutput(text,['cpp'],input,evidence.evidence);

test('Wiki accepts complete wrapped JSON and common citation notation without changing source identities',()=>{
  const raw='以下是结果：\n```JSON\n'+output('# 模块职责\n\n## 功能\n实现 [e104, e105]，关联【E106】。',{evidenceIds:undefined,unusedMetadata:'ignore',aliases:['别名',null,'bad\nline']})+'\n```\n';
  const result=inspect(raw);
  assert.equal(result.issue,null);
  assert.equal(result.pages[0].body,'## 功能\n实现 [e104][e105]，关联[e106]。');
  assert.deepEqual(result.pages[0].evidenceIds,['e104','e105','e106']);
  assert.deepEqual(result.pages[0].aliases,['别名']);
  assert.equal(result.pages[0].unusedMetadata,undefined);
});

test('Wiki rejects foreign citations, ambiguous objects, truncated JSON and missing topics with distinct reasons',()=>{
  assert.equal(inspect(output('实现 [e1]。')).issue.reason,'unknown_citations');
  assert.equal(inspect(output('实现 [e104, e999]。')).issue.reason,'unknown_citations');
  assert.equal(inspect(output('没有引用。')).issue.reason,'missing_citations');
  assert.equal(inspect(output()+'\n'+output()).issue.reason,'invalid_json');
  assert.equal(inspect(output().slice(0,-3)).issue.reason,'invalid_json');
  assert.equal(inspect(output(undefined,{topic:'overview'})).issue.reason,'topic_mismatch');
  assert.equal(inspect(JSON.stringify({pages:[]})).issue.reason,'page_count');
  assert.equal(inspect(output(undefined,{title:'bad\nline'})).issue.reason,'page_fields');
  assert.equal(inspect(output('---\nstatus: confirmed\n---\n[e104]')).issue.reason,'body_format');
  // Quoted braces and Windows paths must survive JSON extraction unchanged.
  const body='## 实现\n`{ \\"}\\" }` in C:\\Project\\Source [e104]。';
  assert.equal(inspect('```json\n'+output(body)+'\n```').pages[0].body,body);
});

function mock(responses) {
  const requests=[];
  const llm={prepareCall:async()=>({config:{maxTokens:8000},stream:async function*(options){
    requests.push(options);
    const respond=responses.shift();assert.ok(respond,'Unexpected extra model request');
    yield* respond(options);
  }})};
  return {llm,requests};
}
const text=value=>async function*(){yield {type:'text-delta',index:0,text:value};yield {type:'finish',reason:{kind:'stop'}};};
const run=(llm,extras={})=>generateWikiPages(llm,{provider:'test',model:'test'},{evidence,input,verify:async()=>{},...extras});

test('Wiki retries an invalid architecture batch with precise feedback and an example using its actual topic and IDs',async()=>{
  const {llm,requests}=mock([text(output('错误引用 [e1]。')),text(output())]),progress=[];
  const pages=await run(llm,{onProgress:item=>progress.push(item)});
  assert.equal(requests.length,2);
  assert.match(requests[0].system,/"topic":"cpp"/);
  assert.match(requests[0].system,/"evidenceIds":\["e104"\]/);
  assert.match(requests[1].system,/上一轮输出未通过校验.*本批不存在.*e1/);
  assert.deepEqual(JSON.parse(requests[1].messages[0].content[0].text).evidence,evidence.evidence);
  assert.equal(requests[1].maxTokens,8000);
  assert.ok(progress.some(item=>item.retryingFormat&&item.repairAttempt===1));
  assert.equal(pages[0].body,page().body);
});

test('Wiki bounds format retries and exposes diagnostics without retaining model text or accepting unknown evidence',async()=>{
  const secret='Bearer synthetic-sensitive-diagnostic';
  const {llm,requests}=mock(Array.from({length:3},()=>text(output(`${secret} [e999]。`))));
  await assert.rejects(run(llm),error=>{
    assert.equal(error.code,'WIKI_MODEL_OUTPUT_INVALID');
    assert.match(error.message,/已自动纠正重试 2 次/);
    assert.equal(error.validation.reason,'unknown_citations');
    assert.equal(error.validation.finishKind,'stop');
    assert.ok(error.validation.responseChars>0);
    assert.doesNotMatch(JSON.stringify(wikiGenerationError(error)),/synthetic-sensitive/);
    return true;
  });
  assert.equal(requests.length,3);
});

test('Wiki uses complete final text blocks when stream deltas are absent or incomplete',async()=>{
  for(const partial of [false,true]) {
    const {llm,requests}=mock([async function*(){
      yield {type:'reasoning-delta',index:0,text:'Never include reasoning.'};
      if(partial) yield {type:'text-delta',index:1,text:'{"pages":['};
      yield {type:'block-end',index:1,block:{type:'text',text:output()}};
      yield {type:'finish',reason:{kind:'stop'}};
    }]);
    assert.equal((await run(llm))[0].body,page().body);
    assert.equal(requests.length,1);
  }
  const {llm}=mock([async function*(){
    yield {type:'text-delta',index:0,text:output()};
    yield {type:'block-end',index:0,block:{type:'text',text:''}};
    yield {type:'finish',reason:{kind:'stop'}};
  }]);
  assert.equal((await run(llm))[0].body,page().body);
});

test('Wiki cancellation prevents a correction request from streaming',async()=>{
  const control=new AbortController(),{llm,requests}=mock([text('invalid')]);
  await assert.rejects(run(llm,{signal:control.signal,onProgress:progress=>{if(progress.retryingFormat)control.abort();}}));
  assert.equal(requests.length,1);
});

test('architecture pages accept more than 512 actual citations but still reject foreign IDs',()=>{
  const items=Array.from({length:600},(_,index)=>({id:`e${index+1}`,kind:'source',path:`Source/${index}.h`}));
  const body=items.map(item=>`实现入口 [${item.id}]。`).join('\n');
  const result=inspectWikiModelOutput(output(body),['cpp'],input,items);
  assert.equal(result.issue,null);
  assert.equal(result.pages[0].evidenceIds.length,600);
  assert.equal(inspectWikiModelOutput(output(`${body}\n未知 [e601]`),['cpp'],input,items).issue.reason,'unknown_citations');
});

test('architecture responsibility cards accept only citations actually supported by the page',()=>{
  assert.equal(inspect(output(undefined,{summary:'入口 [e104]。'})).pages[0].summary,'入口 [e104]。');
  assert.equal(inspect(output(undefined,{summary:'未知 [e999]。'})).pages[0].summary,undefined);
  assert.equal(inspect(output(undefined,{summary:'本页未引用 [e105]。'})).pages[0].summary,undefined);
});
