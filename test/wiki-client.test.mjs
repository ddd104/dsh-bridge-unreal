import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import React from 'react';
import Renderer,{act} from 'react-test-renderer';
import {WikiPanel} from '../src/wiki-client.mjs';

const h=React.createElement;
const project={name:'车辆工程',projectHandle:`project-${'a'.repeat(64)}`,editorId:'editor-a',bindingVersion:2};
const reviewScope={projectHandle:project.projectHandle,bindingVersion:2};
const modelChoices=[
  {id:'model-a',provider:'provider-a',model:'default',label:'默认模型'},
  {id:'model-b',provider:'provider-b',model:'custom',label:'自定义模型',providerLabel:'本机服务'},
];
const defaults={
  models:async()=>({models:modelChoices,defaultModelId:'model-a'}),
  status:async()=>({job:null}),
  generate:async()=>assert.fail('No generation expected'),
  cancel:async()=>assert.fail('No cancellation expected'),
};

function draft(draftId='draft-a') {
  const page=(slug,title,disposition='new')=>({slug,title,topic:'overview',relativePath:`ProjectKnowledge/GeneratedWiki/${slug}.md`,
    markdown:`# ${title}\n<script>raw markup</script>\n源码见 [e1]。`,disposition,published:false,
    sources:[{id:'e1',kind:'source',path:'Source/Main.cpp',location:{startLine:5,endLine:8}}]});
  return {writable:true,draft:{draftId,warnings:['有一个未保存的资产。'],coverage:{files:2,assets:1},pages:[
    page('overview','概览'),{...page('startup','启动流程','update'),previousMarkdown:'## 保存前'},page('manual','手工维护页','protected'),
  ]}};
}

async function mount(t,props) {
  let tree;
  await act(async()=>{tree=Renderer.create(h(WikiPanel,{...defaults,...props}));});
  t.after(async()=>{await act(async()=>tree.unmount());});
  return {
    tree,text:()=>JSON.stringify(tree.toJSON()),
    update:props=>tree.update(h(WikiPanel,{...defaults,...props})),
    button:label=>tree.root.findAllByType('button').find(node=>node.children.includes(label)),
    article:slug=>tree.root.findAllByType('article').find(node=>node.findAllByType('code')[0].children[0].endsWith(`/${slug}.md`)),
  };
}

test('Wiki settings start generation with the chosen model, load the finished draft and publish only reviewed checkboxes',async t=>{
  const calls=[];
  const running={jobId:'generation-a',status:'running',phase:'generating'};
  let nextDraft={writable:true,draft:null};
  let checkCount=0;
  const ui=await mount(t,{project,
    models:async options=>{assert.deepEqual(options,reviewScope);return defaults.models();},
    status:async options=>{
      checkCount++;
      if(!options.jobId)return {job:null};
      assert.deepEqual(options,{...reviewScope,jobId:'generation-a'});
      nextDraft=draft();
      return {job:{...running,status:'succeeded',phase:'staging'}};
    },
    generate:async options=>{calls.push(['generate',options]);return {job:running};},
    review:async options=>{calls.push(['read',options]);return nextDraft;},
    publish:async options=>{
      calls.push(['write',options]);
      if(options.slug==='startup')throw new Error('引用源码已变化，请重新生成草稿。');
      return {disposition:'created'};
    },
  });
  const modelPicker=ui.tree.root.findByType('select');
  assert.equal(modelPicker.props.value,'model-a');
  assert.match(ui.text(),/自定义模型 · 本机服务/);
  await act(async()=>modelPicker.props.onChange({target:{value:'model-b'}}));
  await act(async()=>ui.button('生成项目 Wiki').props.onClick());
  const {requestId,...request}=calls[1][1];
  assert.match(requestId,/^[a-f\d-]{36}$/);
  assert.deepEqual(request,{...reviewScope,modelId:'model-b',mode:'architecture',topics:['overview','cpp','blueprints','levels','assets','design','rules','team']});
  assert.match(ui.text(),/AI 正在撰写 Wiki 草稿/);
  assert.equal(ui.button('生成项目 Wiki').props.disabled,true);
  assert.equal(ui.button('更新项目 Wiki').props.disabled,true);
  assert.equal(ui.button('复制生成指令'),undefined);
  await act(async()=>{
    const deadline=Date.now()+3000;
    while(checkCount<2&&Date.now()<deadline)await delay(30);
  });
  assert.equal(checkCount,2);
  assert.deepEqual(calls.filter(([type])=>type==='read'),[['read',reviewScope],['read',reviewScope]]);
  assert.match(ui.text(),/采用 2 个工程文件和 1 个资产/);
  assert.match(ui.text(),/有一个未保存的资产/);
  assert.equal(ui.tree.root.findAllByType('script').length,0);
  assert.match(ui.text(),/第 5–8 行/);
  assert.match(ui.text(),/保存前/);
  assert.equal(ui.article('manual').findAllByType('input').length,0);
  assert.equal(ui.button('保存所选页面').props.disabled,true);
  for(const slug of ['overview','startup'])await act(async()=>ui.article(slug).findByType('input').props.onChange());
  await act(async()=>ui.button('保存所选页面（2）').props.onClick());
  assert.deepEqual(calls.filter(([type])=>type==='write'),['overview','startup'].map(slug=>['write',{...reviewScope,draftId:'draft-a',slug}]));
  assert.match(ui.text(),/已保存 1 页/);
  assert.match(ui.text(),/引用源码已变化/);
  assert.equal(ui.article('overview').findAllByType('input').length,0);
  assert.equal(ui.article('startup').findByType('input').props.checked,true);
});

test('incremental update sends its explicit mode and reports no-change without saving pages',async t=>{
  let called;
  const ui=await mount(t,{project,review:async()=>({writable:true,draft:null}),publish:async()=>assert.fail('Updates require review before saving'),
    generate:async options=>{called=options;return {job:{jobId:'update-job',status:'succeeded',incremental:true,changedPages:0,unchangedPages:70}};}});
  assert.ok(ui.button('更新项目 Wiki'));
  await act(async()=>ui.button('更新项目 Wiki').props.onClick());
  assert.equal(called.incremental,true);assert.equal(called.mode,'architecture');
  assert.match(ui.text(),/0 页需要更新，70 页无需改动/);
  assert.match(ui.text(),/首次更新需要建立缓存/);
  const architecture=ui.tree.root.findAllByType('input').find(node=>node.props.type==='checkbox');
  await act(async()=>architecture.props.onChange({target:{checked:false}}));
  assert.equal(ui.button('更新项目 Wiki'),undefined);
});

test('a replacement draft clears selections tied to the previous draft',async t=>{
  let next=draft();
  const ui=await mount(t,{project,review:async()=>next,publish:async()=>assert.fail('New draft requires a new selection'),
    generate:async()=>({job:{jobId:'replacement',status:'succeeded',phase:'staging'}})});
  await act(async()=>ui.article('overview').findByType('input').props.onChange());
  assert.equal(ui.button('保存所选页面（1）').props.disabled,false);
  next=draft('draft-replacement');
  await act(async()=>ui.button('生成项目 Wiki').props.onClick());
  assert.equal(ui.article('overview').findByType('input').props.checked,false);
  assert.equal(ui.button('保存所选页面').props.disabled,true);
});

test('late review after rebinding does not reveal the previous project draft',async t=>{
  const current={...project,bindingVersion:3};
  let finish;
  const review=options=>options.bindingVersion===project.bindingVersion?new Promise(resolve=>{finish=resolve;}):Promise.resolve({writable:true,draft:null});
  const publish=async()=>assert.fail('Rebinding cannot trigger a write');
  const ui=await mount(t,{project,review,publish});
  await act(async()=>ui.update({project:current,review,publish}));
  await act(async()=>finish(draft()));
  assert.match(ui.text(),/当前工程还没有可审核的草稿/);
  assert.doesNotMatch(ui.text(),/手工维护页/);
});

test('Wiki settings recover a running job and allow cancelling it without rewriting a previous draft',async t=>{
  const running={jobId:'generation-a',status:'running',phase:'collecting'};
  let reviewCount=0;
  const ui=await mount(t,{project,
    status:async scope=>{assert.deepEqual(scope,reviewScope);return {job:running};},
    review:async()=>{reviewCount++;return draft();},
    cancel:async scope=>{
      assert.deepEqual(scope,{...reviewScope,jobId:'generation-a'});
      return {job:{...running,status:'cancelled'}};
    },
  });
  assert.match(ui.text(),/正在收集工程资料/);
  assert.equal(ui.button('生成项目 Wiki').props.disabled,true);
  await act(async()=>ui.button('取消生成').props.onClick());
  assert.match(ui.text(),/生成已取消/);
  assert.equal(ui.button('生成项目 Wiki').props.disabled,false);
  assert.equal(ui.article('overview').findByType('input').props.disabled,false);
  assert.equal(reviewCount,1);
});
