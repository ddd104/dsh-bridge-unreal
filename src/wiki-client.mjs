import React, {useEffect,useId,useRef,useState} from 'react';
import {settingsColors} from './settings-ui.mjs';

const h=React.createElement;
const topics={overview:'项目总览',cpp:'代码框架与功能归属',blueprints:'蓝图',levels:'关卡',assets:'资产关系',design:'设计意图',rules:'业务规则',team:'团队约定'};
const dispositions={new:'新页面',update:'更新已有生成页',unchanged:'内容相同',protected:'已保护 · 需手动合并'};
const sourceKinds={descriptor:'工程描述',config:'配置',source:'源码',document:'文档',asset:'资产快照'};
const splitPaths=value=>[...new Set(value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean))];
const jobPhases={snapshot:'正在准备已保存资产的结构与关系…',collecting:'正在收集工程资料…',generating:'AI 正在撰写 Wiki 草稿…',staging:'正在整理草稿和来源…'};
const running=job=>job?.status==='running';

const styles=`
.ub-wiki fieldset{min-width:0;margin:0;padding:0;border:0}
.ub-wiki legend{margin-bottom:8px;font-size:13px;font-weight:600}
.ub-wiki-topics{display:flex;flex-wrap:wrap;gap:6px 16px}
.ub-wiki .ub-wiki-check{display:inline-flex;align-items:center;gap:7px;font-size:13px;cursor:pointer}
.ub-wiki .ub-wiki-check input[type=checkbox]{appearance:auto;display:inline-block;width:auto;height:auto;margin:0;padding:0;accent-color:var(--ub-accent)}
.ub-wiki textarea{display:block;width:100%;min-width:0;min-height:72px;resize:vertical;padding:8px 10px;border:1px solid var(--ub-border);border-radius:7px;background:var(--ub-surface);color:inherit;font:inherit;font-size:13px}
.ub-wiki textarea:focus-visible{outline:2px solid var(--ub-accent);outline-offset:2px}
.ub-wiki-separator{border-top:1px solid var(--ub-border);padding-top:16px}
.ub-wiki-warnings,.ub-wiki-sources{margin:6px 0 0;padding-inline-start:1.2em;overflow-wrap:anywhere;font-size:13px}
.ub-wiki-page{padding:12px;border:1px solid var(--ub-border);border-radius:8px;min-width:0}
.ub-wiki-page-title{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px}
.ub-wiki code{overflow-wrap:anywhere;word-break:break-word}
.ub-wiki-page summary{cursor:pointer;margin-top:6px;font-size:13px}
.ub-wiki-page pre{padding:10px;background:var(--ub-surface);border-radius:7px;max-height:320px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.6 ui-monospace,Consolas,monospace}
`;

function sourceLabel(source) {
  const location=source.location;
  const start=location?.lineStart??location?.startLine,end=location?.lineEnd??location?.endLine;
  const lines=start?`第 ${start}${end&&end!==start?`–${end}`:''} 行`:location?.lineNumbers?.length?`第 ${location.lineNumbers.join('、')} 行`:'';
  const page=location?.page?`第 ${location.page} 页`:'';
  return [sourceKinds[source.kind]??source.kind,source.section,source.graph,lines||page].filter(Boolean).join(' · ');
}

function Feedback({message,tone='error'}) {
  return message?h('p',{role:tone==='error'?'alert':'status',className:'ub-feedback',style:{color:settingsColors[tone]}},message):null;
}

const canSave=page=>!page.published&&['new','update'].includes(page.disposition);

function DraftPage({page,selected,onSelect,disabled}) {
  const previewLabel=`查看草稿：${page.title}`;
  return h('article',{className:'ub-wiki-page'},
    h('div',{className:'ub-wiki-page-title'},
      canSave(page)?h('label',{className:'ub-wiki-check'},
        h('input',{type:'checkbox',checked:selected,disabled,onChange:onSelect}),h('strong',null,page.title)):h('strong',null,page.title),
      h('span',{className:'ub-subtitle'},topics[page.topic]??page.topic),
      h('span',{className:'ub-badge'},page.published?'已保存':dispositions[page.disposition])),
    h('p',{className:'ub-field-hint'},h('code',null,page.relativePath)),
    h('details',null,h('summary',null,previewLabel),h('pre',{tabIndex:0,'aria-label':previewLabel},page.markdown),
      page.sources?.length?h('ul',{'aria-label':'草稿引用',className:'ub-wiki-sources'},page.sources.map(source=>
        h('li',{key:source.id},`[${source.id}] `,h('code',null,source.path),` · ${sourceLabel(source)}`))):null),
    page.previousMarkdown!==undefined?h('details',null,h('summary',null,'查看保存前的内容'),h('pre',{tabIndex:0,'aria-label':'保存前的内容'},page.previousMarkdown)):null);
}

function BoundWikiPanel({project,review,publish,models:readModels,generate,status,cancel}) {
  const id=useId();
  const [scope]=useState(()=>({projectHandle:project.projectHandle,bindingVersion:project.bindingVersion}));
  const [enabledTopics,setEnabledTopics]=useState(()=>Object.keys(topics));
  const [fullArchitecture,setFullArchitecture]=useState(true);
  const [focus,setFocus]=useState('');
  const [sources,setSources]=useState('');
  const [assets,setAssets]=useState('');
  const [models,setModels]=useState([]);
  const [modelId,setModelId]=useState('');
  const [modelsLoading,setModelsLoading]=useState(true);
  const [modelsError,setModelsError]=useState('');
  const [partialCatalog,setPartialCatalog]=useState(false);
  const [job,setJob]=useState(null);
  const [statusReady,setStatusReady]=useState(false);
  const [statusError,setStatusError]=useState('');
  const [command,setCommand]=useState('');
  const [commandError,setCommandError]=useState('');
  const [reviewState,setReviewState]=useState(null);
  const [selected,setSelected]=useState([]);
  const [busy,setBusy]=useState('review');
  const [reviewError,setReviewError]=useState('');
  const [publishError,setPublishError]=useState('');
  const [notice,setNotice]=useState('');
  const draftRequest=useRef(0),publishing=useRef(false),jobRequest=useRef(null),modelRequest=useRef(0);
  const mounted=useRef(false),reviewedDraftId=useRef(null);
  const working=running(job)||command==='generate'||command==='cancel';

  const sourcePaths=splitPaths(sources),assetPaths=splitPaths(assets);
  const formError=sourcePaths.length>12?'最多填写 12 个源码或文档路径。':assetPaths.length>8?'最多填写 8 个资产路径。':
    [...sourcePaths,...assetPaths].some(value=>value.length>512)?'单条路径最多填写 512 个字符。':'';
  const applyReview=value=>{
    const sameDraft=reviewedDraftId.current===value.draft?.draftId;
    reviewedDraftId.current=value.draft?.draftId;
    setReviewState(value);
    setSelected(previous=>sameDraft?previous.filter(slug=>value.draft?.pages.some(page=>page.slug===slug&&canSave(page))):[]);
  };

  const refresh=async()=>{
    if(publishing.current)return;
    const request=++draftRequest.current;
    const current=()=>mounted.current&&request===draftRequest.current;
    setBusy('review');setReviewError('');
    try{
      const next=await review(scope);
      if(current())applyReview(next);
    }catch(failure){if(current())setReviewError(failure.message??'读取草稿失败，请重试。');}
    finally{if(current())setBusy('');}
  };
  const loadModels=async()=>{
    const request=++modelRequest.current;
    const current=()=>mounted.current&&request===modelRequest.current;
    setModelsLoading(true);setModelsError('');setPartialCatalog(false);
    try{
      const result=await readModels(scope);
      if(!current())return;
      setModels(result.models);
      setPartialCatalog(result.partial===true);
      setModelId(previous=>{
        if(result.models.some(item=>item.id===previous))return previous;
        if(result.models.some(item=>item.id===result.defaultModelId))return result.defaultModelId;
        return result.models[0]?.id??'';
      });
    }catch(failure){
      if(current()){setModelsError(failure.message??'读取模型列表失败，请重试。');setModels([]);setModelId('');}
    }finally{if(current())setModelsLoading(false);}
  };

  const acceptJob=next=>setJob(previous=>
    previous&&previous.jobId===next?.jobId&&!running(previous)&&running(next)?previous:next);
  const readInitialStatus=async current=>{
    try{
      const value=await status(scope);
      if(current()){acceptJob(value.job);setStatusReady(true);setStatusError('');}
    }catch(failure){if(current())setStatusError(failure.message??'读取生成状态失败，请重试。');}
  };
  useEffect(()=>{
    mounted.current=true;
    let active=true;
    void refresh();
    void loadModels();
    void readInitialStatus(()=>active);
    return ()=>{active=false;mounted.current=false;draftRequest.current++;modelRequest.current++;jobRequest.current=null;};
  },[]);

  useEffect(()=>{
    if(!running(job))return;
    let active=true,timer;
    const poll=async()=>{
      try{
        const value=await status({...scope,jobId:job.jobId});
        if(!active)return;
        setStatusError('');acceptJob(value.job);
        if(running(value.job))timer=setTimeout(poll,700);
      }catch(failure){
        if(!active)return;
        setStatusError(failure.message??'暂时无法读取进度，正在重试。');
        timer=setTimeout(poll,1400);
      }
    };
    timer=setTimeout(poll,700);
    return ()=>{active=false;clearTimeout(timer);};
  },[job?.jobId,job?.status,scope,status]);

  useEffect(()=>{
    if(job?.status==='succeeded'||job?.partial)void refresh();
  },[job?.jobId,job?.status]);

  const runCommand=async(mode,action)=>{
    if(jobRequest.current)return;
    const token={};
    jobRequest.current=token;
    const current=()=>mounted.current&&jobRequest.current===token;
    setCommand(mode);setCommandError('');setPublishError('');setNotice('');
    try{
      const value=await action();
      if(current()){setStatusError('');setStatusReady(true);acceptJob(value.job);}
    }catch(failure){if(current())setCommandError(failure.message??'Wiki 生成操作失败，请重试。');}
    finally{if(current()){jobRequest.current=null;setCommand('');}}
  };
  const start=(incremental=false)=>{
    if(publishing.current||running(job))return;
    return runCommand('generate',()=>generate({
      ...scope,modelId,requestId:crypto.randomUUID(),topics:enabledTopics,mode:fullArchitecture?'architecture':'focused',
      ...(incremental?{incremental:true}:{}),
      ...(focus.trim()?{focus:focus.trim()}:{}),
      ...(!fullArchitecture&&sourcePaths.length?{sourcePaths}:{}),
      ...(!fullArchitecture&&assetPaths.length?{assetPaths}:{}),
    }));
  };

  const draft=reviewState?.draft;
  const coverage=draft?.coverage;
  const savePages=async()=>{
    if(publishing.current||working||jobRequest.current)return;
    publishing.current=true;
    setBusy('publish');setPublishError('');setNotice('');
    const pages=draft.pages.filter(page=>canSave(page)&&selected.includes(page.slug));
    let saved=0;
    try{
      for(const page of pages){
        if(!mounted.current)break;
        await publish({...scope,draftId:draft.draftId,slug:page.slug});
        saved++;
        if(!mounted.current)break;
        setReviewState(state=>({...state,draft:{...state.draft,pages:state.draft.pages.map(item=>item.slug===page.slug?{...item,published:true}:item)}}));
        setSelected(previous=>previous.filter(slug=>slug!==page.slug));
      }
    }catch(failure){
      if(mounted.current)setPublishError(failure.message??'保存草稿失败，请重试。');
    }finally{
      publishing.current=false;
      if(mounted.current){
        setBusy('');
        if(saved)setNotice(`已保存 ${saved} 页。可使用本页的「更新基础索引」纳入全文检索，再按需生成向量索引。`);
      }
    }
  };

  const field=(suffix,label,control,hint)=>h('div',{className:'ub-field'},
    h('label',{htmlFor:`${id}-${suffix}`},label),control,hint?h('p',{className:'ub-field-hint'},hint):null);
  const progress=job?.phase==='generating'&&Number.isInteger(job.completedUnits)
    ? `${job.retryingFormat?`正在纠正格式或引用（第 ${job.repairAttempt}/2 次）`:'AI 正在撰写架构 Wiki'}：${job.currentUnit??''}（已完成 ${job.completedUnits} 批${job.reusedUnits?`，复用 ${job.reusedUnits} 批`:''}${Number.isInteger(job.modelCalls)?`，模型请求 ${job.modelCalls} 次`:''}${job.activeRequests?`，并行 ${job.activeRequests} 批`:''}）…`
    :job?.phase==='collecting'&&Number.isInteger(job.totalFiles)?`正在收集工程资料（${job.scannedFiles}/${job.totalFiles} 个文件）…`
    :job?.phase==='generating'&&Number.isInteger(job.totalTopics)
    ? `${job.retryingLength?'正在缩小批次继续生成':'AI 正在撰写 Wiki 草稿'}（已完成 ${job.completedTopics}/${job.totalTopics} 个主题）…`
    : jobPhases[job?.phase];
  const statusMessage=command==='generate'?'正在启动生成…':command==='cancel'?'正在取消生成…':
    running(job)?progress??'正在生成…':job?.status==='cancelled'?'生成已取消。':
      job?.status==='succeeded'?(job.incremental?`增量检查完成：${job.changedPages??0} 页需要更新，${job.unchangedPages??0} 页无需改动${job.protectedPages?`，${job.protectedPages} 页含人工修改需手动合并`:''}。${job.changedPages?'请在下方审核并保存。':''}`:'草稿已生成，可在下方审核。'):'';
  const generationError=job?.status==='failed'?(job.error?.message??(typeof job.error==='string'?job.error:'生成失败，请重试。')):'';
  const canGenerate=statusReady&&!statusError&&!working&&!command&&!busy&&!modelsLoading&&!!modelId&&enabledTopics.length>0&&(fullArchitecture||!formError);

  return h(React.Fragment,null,
    h('label',{className:'ub-wiki-check'},h('input',{type:'checkbox',checked:fullArchitecture,disabled:working,onChange:event=>setFullArchitecture(event.target.checked)}),'全工程架构与功能归属'),
    h('p',{className:'ub-field-hint'},fullArchitecture?'覆盖工程模块、脚本、资料及可读取的资产，说明模块职责、功能承担者与协作关系。独立模块并行生成，未变化的结果跨重启复用。':'聚焦概览：按下方重点和指定路径采集少量资料。'),
    field('model','AI 模型',h('select',{id:`${id}-model`,value:modelId,disabled:working||modelsLoading||!models.length,
      onChange:event=>setModelId(event.target.value)},
    !models.length?h('option',{value:''},modelsLoading?'正在加载模型…':'没有可用模型'):null,
    models.map(item=>h('option',{key:item.id,value:item.id},item.providerLabel?`${item.label} · ${item.providerLabel}`:item.label))),
    '工程资料会发送给所选模型，请求额度使用 DSH 中的模型配置。'),
    modelsError?h(Feedback,{message:modelsError}):null,
    !modelsLoading&&(!models.length||partialCatalog)?h('div',{className:'ub-actions'},
      h('p',{className:'ub-field-hint'},partialCatalog?'部分模型服务暂不可用。':'可在 DSH 模型设置中启用可用的文本模型。'),
      h('button',{type:'button',onClick:loadModels},'刷新模型')):null,
    h('fieldset',{disabled:working},h('legend',null,'生成主题'),h('div',{className:'ub-wiki-topics'},Object.entries(topics).map(([topic,label])=>
      h('label',{key:topic,className:'ub-wiki-check'},
        h('input',{type:'checkbox',checked:enabledTopics.includes(topic),onChange:()=>{
          setEnabledTopics(previous=>previous.includes(topic)?previous.filter(value=>value!==topic):Object.keys(topics).filter(value=>value===topic||previous.includes(value)));
        }}),label)))),
    field('focus','重点（可选）',h('input',{id:`${id}-focus`,value:focus,maxLength:250,disabled:working,placeholder:'例如：启动流程和车辆显示系统',onChange:event=>setFocus(event.target.value)})),
    !fullArchitecture?h('details',null,h('summary',null,'指定项目文件或资产（可选）'),
      h('div',{className:'ub-grid',style:{marginTop:12}},
        field('sources','源码或资料文件',h('textarea',{id:`${id}-sources`,value:sources,maxLength:6144,disabled:working,placeholder:'Source/MyGame/MyGameMode.cpp',onChange:event=>setSources(event.target.value)}),'填写相对工程根的文件路径，每行一个。'),
        field('assets','UE 资产路径',h('textarea',{id:`${id}-assets`,value:assets,maxLength:4096,disabled:working,placeholder:'/Game/Core/BP_GameMode.BP_GameMode',onChange:event=>setAssets(event.target.value)}),'每行一个对象路径。需要已导入的 UE 快照。'))):null,
    h(Feedback,{message:fullArchitecture?'':formError}),
    h('div',{className:'ub-actions'},
      h('button',{type:'button',className:'ub-primary',onClick:()=>start(),disabled:!canGenerate},'生成项目 Wiki'),
      fullArchitecture?h('button',{type:'button',onClick:()=>start(true),disabled:!canGenerate},'更新项目 Wiki'):null,
      running(job)?h('button',{type:'button',disabled:!!command,onClick:()=>runCommand('cancel',()=>cancel({...scope,jobId:job.jobId}))},'取消生成'):null,
      statusError&&!statusReady?h('button',{type:'button',disabled:!!command,onClick:()=>runCommand('status',()=>status(scope))},'重试读取状态'):null),
    fullArchitecture?h('p',{className:'ub-field-hint'},'更新项目 Wiki：重新检查来源，复用未变化内容，只展示需要保存的差异。旧版 Wiki 首次更新需要建立缓存；新增或缺失页面会补齐，人工修改不会自动覆盖。'):null,
    statusMessage?h('p',{role:'status',className:'ub-field-hint'},statusMessage):null,
    job&&!running(job)&&Number.isInteger(job.modelCalls)?h('p',{className:'ub-field-hint'},`本次模型请求 ${job.modelCalls} 次 · 复用 ${job.reusedUnits??0} 个已完成批次`):null,
    h(Feedback,{message:commandError||statusError||generationError}),
    h('div',{className:'ub-wiki-separator ub-stack'},
      h('div',{className:'ub-actions'},h('h4',{style:{margin:0}},'审核与保存'),
        reviewError?h('button',{type:'button',disabled:!!busy,onClick:refresh},'重新读取草稿'):null,
        draft?h('button',{type:'button',disabled:working||!!busy,onClick:()=>setSelected(draft.pages.filter(canSave).map(page=>page.slug))},'选择全部可保存页面'):null,
        draft?h('button',{type:'button',className:'ub-primary',disabled:working||!!busy||!reviewState.writable||!selected.length,onClick:savePages},`保存所选页面${selected.length?`（${selected.length}）`:''}`):null),
      busy?h('p',{role:'status',className:'ub-field-hint'},busy==='review'?'正在读取草稿…':'正在保存页面…'):null,
      h(Feedback,{message:reviewError||publishError}),h(Feedback,{message:notice,tone:'success'}),
      !busy&&!reviewError&&!draft?h('p',{className:'ub-field-hint'},'当前工程还没有可审核的草稿。'):null,
      draft&&!reviewState.writable?h('p',{className:'ub-field-hint'},'当前项目知识写入已关闭，仍可审核草稿。'):null,
      coverage&&Number.isInteger(coverage.files)&&Number.isInteger(coverage.assets)?h('p',{className:'ub-field-hint'},
        [`采用 ${coverage.files} 个工程文件和 ${coverage.assets} 个资产的证据`,coverage.snapshot?.excludedCount?`快照有 ${coverage.snapshot.excludedCount} 个排除项`:'',coverage.discoveryTruncated||coverage.budgetTruncated?'本次采集已达范围上限':''].filter(Boolean).join(' · ')):null,
      coverage?.mode==='architecture'?h('p',{className:'ub-field-hint'},`代码/脚本模块 ${coverage.modules} 个 · ${coverage.partial?'生成尚未完成，可重试复用已完成批次':coverage.complete?'采集范围内未发现来源缺口':'存在覆盖缺口，请查看导航与覆盖报告'}`):null,
      draft?.warnings?.length?h('div',null,h('p',{className:'ub-field-hint'},'资料覆盖提示'),
        h('ul',{className:'ub-wiki-warnings'},draft.warnings.map((warning,index)=>h('li',{key:index},typeof warning==='string'?warning:warning.message??warning.code)))):null,
      draft?.pages.map(page=>h(DraftPage,{key:page.slug,page,selected:selected.includes(page.slug),disabled:working||!!busy||!reviewState.writable,
        onSelect:()=>setSelected(previous=>previous.includes(page.slug)?previous.filter(slug=>slug!==page.slug):[...previous,page.slug])}))));
}

export function WikiPanel({project,...actions}) {
  return h('section',{className:'ub-card ub-wiki ub-stack','aria-label':'AI 生成项目 Wiki'},
    h('style',null,styles),
    h('div',null,h('h3',null,'AI 生成项目 Wiki'),
      h('p',{className:'ub-subtitle'},'一键生成项目框架、模块职责和功能归属说明，审核后保存到工程知识库。')),
    project?h(BoundWikiPanel,{key:JSON.stringify([project.projectHandle,project.editorId,project.bindingVersion]),project,...actions}):
      h('p',{className:'ub-field-hint'},'请先在当前对话的 Unreal Editor 面板绑定 UE 工程。'));
}
