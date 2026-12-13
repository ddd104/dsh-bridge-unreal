import React,{useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {TYPERT_REMOTE} from './remote.mjs';
import {registerVisualToolviews} from './visual-client.mjs';
import {registerSettingsClient} from './settings-client.mjs';
import {ExecutionStatus} from './execution-client.mjs';
import {CachePanel} from './cache-client.mjs';
import {UeInstallPanel} from './ue-install-client.mjs';
import {EmbeddingPanel} from './embedding-client.mjs';
import {DockDisclosure} from './dock-disclosure.mjs';

const h=React.createElement;
const colors={
  panel:'var(--dsw-alias-bg-layer-1, #fff)',
  surface:'var(--dsw-alias-bg-layer-2, #fff)',
  border:'var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
  text:'var(--dsw-alias-label-primary, #17191d)',
  muted:'var(--dsw-alias-label-secondary, #62666d)',
  accent:'var(--dsw-alias-brand-primary, #17191d)',
  online:'var(--dsw-alias-state-success-primary, #15803d)',
  warning:'var(--dsw-alias-state-warn-label, #a16207)',
  error:'var(--dsw-alias-state-error-primary, #b91c1c)'
};
const assetName=path=>path.split('/').pop()?.split('.')[0]||path;
const selectionName=item=>item.label||item.name||assetName(item.path);
const selectionType=item=>item.kind==='actor'?(item.runtime?'运行 Actor':'Actor'):item.kind==='component'?(item.runtime?'运行组件':item.source==='blueprint_editor'?'蓝图组件':'组件'):'资产';
const netModeLabel={standalone:'单机',client:'客户端',listen_server:'监听服务器',dedicated_server:'专用服务器'};
const runtimeIdentity=target=>[`PIE 实例 ${target.pieInstance}`,netModeLabel[target.netMode]??target.netMode].filter(Boolean).join(' · ');
const snapshotReason={actor_destroyed:'Actor 已销毁',object_destroyed:'对象已销毁',world_unloaded:'世界已卸载',pie_ended:'本次 PIE 已结束',tracking_evicted:'跟踪句柄已回收',session_changed:'运行会话已变化',editor_disconnected:'编辑器已离线'};
const snapshotStatus=snapshot=>snapshot.status==='disconnected'?'编辑器已离线':snapshot.status==='expired'?(snapshotReason[snapshot.reason]??'运行目标已失效'):'已采集';
const captureTime=value=>{const date=new Date(value);return Number.isNaN(date.getTime())?String(value):date.toLocaleString('zh-CN',{hour12:false});};

export const inject=['slots','sessions','remote'];
export function mainSessionId(snapshot){
  const visible=Object.values(snapshot?.byId??{}).filter(session=>(session.retainedBy?.mainView??0)>0);
  return visible.length===1?visible[0].id:null;
}

export function UnrealDock({read,bind,editAssetCandidates}) {
  const [state,setState]=useState(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [expanded,setExpanded]=useState(false);
  const [liveExpanded,setLiveExpanded]=useState(false);
  const contextVersion=useRef(0);

  useEffect(()=>{
    ++contextVersion.current;
    let active=true;
    let timer;
    let interval=700;
    setState(null);
    setExpanded(false);
    setLiveExpanded(false);
    setBusy(false);
    const refresh=async()=>{
      try{
        const next=await read();
        interval=next.executionSafety?.active||next.editorWrite?700:2000;
        if(active){setState(previous=>previous&&previous.version>next.version?previous:next);setError('');}
      }catch(e){if(active)setError(e.message??String(e));}
      finally{if(active)timer=setTimeout(refresh,interval);}
    };
    refresh();
    return()=>{active=false;++contextVersion.current;clearTimeout(timer);};
  },[read]);

  const select=async event=>{
    const context=contextVersion.current;
    setBusy(true);
    setExpanded(false);
    try{const next=await bind(event.target.value||null);if(context===contextVersion.current){setState(previous=>previous&&previous.version>next.version?previous:next);setError('');}}
    catch(e){if(context===contextVersion.current)setError(e.message??String(e));}
    finally{if(context===contextVersion.current)setBusy(false);}
  };

  const editCandidates=async(action,paths)=>{
    const context=contextVersion.current;
    setBusy(true);
    try{
      const next=await editAssetCandidates({editorId:state.editorId,revision:state.assetCandidates.revision,action,...(paths?{paths}:{})});
      if(context===contextVersion.current){setState(previous=>previous&&previous.version>next.version?previous:next);setError('');}
    }catch(e){if(context===contextVersion.current)setError(e.message??String(e));}
    finally{if(context===contextVersion.current)setBusy(false);}
  };

  const assets=state?.selection??[];
  const connected=!!state?.connected;
  const manual=state?.selectionMode==='manual_assets';
  const live=manual?state?.liveSelection??[]:[];
  const canEditCandidates=connected&&!busy&&!!state?.assetCandidates&&!!editAssetCandidates;
  const count=assets.length;
  const types=[...new Set(assets.map(selectionType))];
  const selectionLabel=types.length===1?types[0]:'对象';
  const runtime=state?.runtime;
  const snapshots=(state?.runtimeSnapshots??[]).slice(-20).reverse();
  const runtimeLabel=!connected?(state?.editorId?'PIE 状态未知 · 编辑器已离线':'PIE 未开始'):!runtime?'PIE 状态暂不可用':runtime.status==='paused'?'PIE 已暂停':runtime.status==='running'?'PIE 运行中':'PIE 未开始 / 已结束';

  const needsAttention=!!(error||state?.writeLock||state?.uncertain||state?.editorWrite?.phase==='uncertain');
  const connectionStatus=needsAttention?'需处理':connected?'已连接':state?.editorId?'连接中断':'未连接';
  return h(DockDisclosure,{status:connectionStatus,statusColor:needsAttention?colors.warning:connected?colors.online:colors.muted},h('section',{
    'aria-label':'Unreal Editor 工作区',
    style:{boxSizing:'border-box',width:'100%',margin:0,padding:'10px 14px',border:`1px solid ${colors.border}`,borderRadius:12,backgroundColor:colors.panel,color:colors.text,boxShadow:'var(--dsw-elevation-panel, 0 2px 8px rgba(0,0,0,.08))',fontSize:12}
  },
    h('div',{style:{display:'flex',alignItems:'center',flexWrap:'wrap',columnGap:12,rowGap:8}},
      h('div',{style:{display:'flex',alignItems:'center',gap:8,flex:'0 0 auto',fontWeight:600,fontSize:13,whiteSpace:'nowrap'}},
        h('span',{'aria-hidden':true,style:{display:'inline-block',width:8,height:8,borderRadius:2,backgroundColor:colors.accent,boxShadow:'0 0 0 3px var(--dsw-alias-border-l1, rgba(0,0,0,.04))'}}),
        'Unreal Editor'),
      h('select',{
        'aria-label':'选择编辑器实例',disabled:busy||!state,value:state?.editorId??'',onChange:select,
        style:{boxSizing:'border-box',flex:'1 1 200px',minWidth:0,height:32,padding:'0 10px',border:`1px solid ${colors.border}`,borderRadius:8,backgroundColor:colors.surface,color:colors.text,font:'inherit',outlineColor:colors.accent,cursor:busy?'wait':'pointer'}
      },
        h('option',{value:''},'选择要连接的项目'),
        ...(state?.editors??[]).map(e=>h('option',{key:e.editorId,value:e.editorId},`${e.project} · UE ${e.engineVersion} · ${e.pid}`)),
        state?.editorId&&!connected?h('option',{value:state.editorId},'已绑定的编辑器离线'):null),
      h('span',{role:'status',style:{display:'inline-flex',alignItems:'center',gap:6,flex:'0 0 auto',color:connected?colors.online:colors.muted,whiteSpace:'nowrap'}},
        h('span',{'aria-hidden':true,style:{width:6,height:6,borderRadius:'50%',backgroundColor:connected?colors.online:colors.muted}}),
        connected?'已连接':state?.editorId?'连接中断':'未连接')),
    state&&Object.hasOwn(state,'runtime')?h('div',{'aria-label':'PIE 运行状态',role:'status',style:{marginTop:8,color:connected&&runtime?.status==='running'?colors.online:runtime?.status==='paused'?colors.warning:colors.muted}},runtimeLabel,runtime?.isSimulating?' · 模拟运行（SIE）':null):null,
    h('div',{style:{display:'flex',alignItems:'center',minHeight:28,marginTop:8,paddingTop:8,borderTop:`1px solid ${colors.border}`}},
      count>0
        ?h('button',{
          type:'button','aria-expanded':expanded,'aria-controls':'unreal-bridge-assets',onClick:()=>setExpanded(value=>!value),
          style:{display:'inline-flex',alignItems:'center',gap:7,padding:0,border:0,background:'none',color:colors.text,font:'inherit',fontWeight:500,cursor:'pointer',outlineColor:colors.accent}
        },
          h('span',{'aria-hidden':true,style:{color:colors.accent,fontSize:14}},'▣'),
          manual?`候选资产 ${count} 个`:`已选择 ${count} 个${selectionLabel}`,
          h('span',{'aria-hidden':true,style:{color:colors.muted,fontSize:10,transform:expanded?'rotate(180deg)':'none',transition:'transform 150ms'}},'▼'))
        :h('span',{style:{color:colors.muted}},manual?'候选列表为空':connected?'未选择对象 · 可在内容浏览器或关卡中选择':'连接项目后可查看所选对象'),
      manual&&count>0?h('button',{type:'button',disabled:!canEditCandidates,onClick:()=>editCandidates('clear'),'aria-label':'清空候选资产',style:{marginLeft:'auto',border:0,background:'none',color:colors.muted,font:'inherit',cursor:canEditCandidates?'pointer':'default'}},'清空'):null),
    manual?h('div',{style:{color:colors.muted,fontSize:11,lineHeight:1.5,marginTop:3}},connected?'在 UE 内容浏览器中右击资产 → 添加到 DSH。可跨目录追加，同一编辑器的对话共享此列表。':'编辑器已离线，以下候选是此前添加的资产。重新连接后可管理列表。'):null,
    count>0&&expanded?h('ul',{
      id:'unreal-bridge-assets','aria-label':manual?'候选资产':'已选择的对象',
      style:{boxSizing:'border-box',maxHeight:160,overflowY:'auto',overscrollBehavior:'contain',margin:'8px 0 0',padding:'4px 8px',listStyle:'none',border:`1px solid ${colors.border}`,borderRadius:8,backgroundColor:colors.surface}
    },assets.map((asset,index)=>h('li',{key:`${asset.path}-${index}`,style:{padding:'7px 5px',borderBottom:index<count-1?`1px solid ${colors.border}`:0,overflowWrap:'anywhere'}},
      h('div',{style:{display:'flex',alignItems:'center',gap:8,fontWeight:500,color:colors.text}},
        h('span',{style:{flex:1}},`${selectionType(asset)} · ${selectionName(asset)}`),
        manual?h('button',{type:'button',disabled:!canEditCandidates,'aria-label':`从候选列表移除 ${selectionName(asset)}`,title:'仅移出候选列表',onClick:()=>editCandidates('remove',[asset.path]),style:{border:0,background:'none',color:colors.muted,font:'inherit',cursor:canEditCandidates?'pointer':'default'}},'移除'):null),
      asset.kind==='component'?h('div',{style:{marginTop:2,color:colors.muted,fontSize:11}},`${asset.source==='blueprint_editor'?'所属蓝图':'所属 Actor'}：${asset.ownerLabel||asset.ownerPath}`):null,
      asset.runtime?h('div',{style:{marginTop:2,color:colors.muted,fontSize:11,lineHeight:1.4}},
        h('div',null,`${runtimeIdentity(asset.runtime)} · ${asset.runtime.status==='paused'?'已暂停':'运行中'}`),
        h('div',null,`世界：${asset.worldPath||asset.runtime.worldId}`)):null,
      h('div',{style:{marginTop:2,color:colors.muted,fontSize:11,lineHeight:1.4}},asset.path)))):null,
    manual&&live.length>0?h('div',{'aria-label':'实时对象信息',style:{marginTop:8,paddingTop:8,borderTop:`1px solid ${colors.border}`}},
      h('button',{type:'button','aria-expanded':liveExpanded,'aria-controls':'unreal-bridge-live-selection',onClick:()=>setLiveExpanded(value=>!value),style:{border:0,padding:0,background:'none',color:colors.muted,font:'inherit',cursor:'pointer'}},`实时对象 ${live.length} 个 · 不改变候选资产`),
      liveExpanded?h('ul',{id:'unreal-bridge-live-selection',style:{maxHeight:160,overflowY:'auto',listStyle:'none',padding:0,margin:'6px 0 0'}},live.map(item=>h('li',{key:item.path,style:{padding:'5px 0',overflowWrap:'anywhere'}},
        h('div',null,`${selectionType(item)} · ${selectionName(item)}`),
        item.kind==='component'?h('div',null,`${item.source==='blueprint_editor'?'所属蓝图':'所属 Actor'}：${item.ownerLabel||item.ownerPath}`):null,
        item.runtime?h('div',null,`${runtimeIdentity(item.runtime)} · ${item.runtime.status==='paused'?'已暂停':'运行中'}`):null,
        item.runtime?h('div',null,`世界：${item.worldPath||item.runtime.worldId}`):null,
        h('div',{style:{color:colors.muted,fontSize:11}},item.path)))):null):null,
    snapshots.length>0?h('div',{'aria-label':'运行历史快照',style:{marginTop:8,paddingTop:8,borderTop:`1px solid ${colors.border}`}},
      h('div',{style:{fontWeight:500}},'运行历史快照'),
      h('div',{style:{marginTop:3,color:colors.muted,fontSize:11,lineHeight:1.4}},'以下为按需采集的历史数据，不随运行自动更新；可继续分析已失效或离线目标。'),
      h('ul',{'aria-label':'最近采集的运行快照',style:{maxHeight:180,overflowY:'auto',overscrollBehavior:'contain',margin:'6px 0 0',padding:0,listStyle:'none'}},
        snapshots.map(snapshot=>h('li',{key:snapshot.snapshotId,style:{padding:'5px 0',overflowWrap:'anywhere'}},
          h('div',{style:{fontWeight:500}},snapshot.label||assetName(snapshot.path),
            h('span',{style:{marginLeft:6,fontWeight:400,color:snapshot.status==='available'?colors.muted:colors.warning}},snapshotStatus(snapshot))),
          h('div',{style:{marginTop:2,color:colors.muted,fontSize:11,lineHeight:1.4}},
            h('time',{dateTime:snapshot.capturedAt},captureTime(snapshot.capturedAt)),` · 帧 ${snapshot.sampledFrame}`,
            snapshot.target?` · ${runtimeIdentity(snapshot.target)}`:null),
          h('div',{style:{marginTop:2,color:colors.muted,fontSize:11,lineHeight:1.4}},[snapshot.project,snapshot.path].filter(Boolean).join(' · ')))))):null,
    state&&(state.executionSafety||state.editorWrite||state.writeLock)?h(ExecutionStatus,{state}):null,
    state?.uncertain&&!state.editorWrite?h('div',{role:'status',style:{color:colors.warning,marginTop:7,overflowWrap:'anywhere'}},`上次操作结果待确认：${state.uncertain.requestId}`):null,
    error?h('div',{role:'alert',style:{color:colors.error,marginTop:7,overflowWrap:'anywhere'}},error):null));
}

export async function apply(ctx) {
  let cacheAccess=null;
  const cacheListeners=new Set();
  const subscribeCache=listener=>{cacheListeners.add(listener);return()=>cacheListeners.delete(listener);};
  const cacheSnapshot=()=>cacheAccess;
  const publishCache=value=>{cacheAccess=value;for(const listener of cacheListeners)listener();};
  const SettingsCache=()=>{
    const access=useSyncExternalStore(subscribeCache,cacheSnapshot,cacheSnapshot);
    return access?h(CachePanel,access):h('p',{role:'status',style:{color:colors.muted}},'缓存服务连接后可查看占用和执行清理。');
  };
  const SettingsKnowledge=props=>{
    const access=useSyncExternalStore(subscribeCache,cacheSnapshot,cacheSnapshot);
    const sessionId=useSyncExternalStore(listener=>ctx.sessions?.list?.subscribe(listener)??(()=>{}),()=>mainSessionId(ctx.sessions?.list?.getSnapshot()),()=>null);
    const boundAccess=useMemo(()=>access?.embedding.forSession(sessionId),[access,sessionId]);
    return boundAccess?h(EmbeddingPanel,{key:sessionId??'unbound',access:boundAccess,...props}):h('p',{role:'status'},'知识服务连接后可保存 API Key、测试连接和管理索引。');
  };
  const SettingsInstaller=()=>{
    const access=useSyncExternalStore(subscribeCache,cacheSnapshot,cacheSnapshot);
    const picker=globalThis.__DSH_DIRECTORY_PICKER__;
    return access?h(UeInstallPanel,{access:access.installer,...(typeof picker?.pick==='function'?{pickDirectory:()=>picker.pick()}: {})}):h('p',{role:'status'},'正在连接 UE 插件安装服务…');
  };
  // Settings belong to the global shell and must remain discoverable without
  // an editor connection or the optional bridge Remote namespace.
  registerSettingsClient(ctx,{renderCache:SettingsCache,renderKnowledge:SettingsKnowledge,renderInstaller:SettingsInstaller});
  await ctx.remote.$mount(TYPERT_REMOTE);
  registerVisualToolviews(ctx);
  ctx.inject(['remote.unrealBridge'],child=>{
    const remoteError=error=>Object.assign(new Error(error.message),{code:error.code,details:error.details});
    const unwrap=async promise=>{const result=await promise;if(!result.ok)throw remoteError(result.error);return result.value;};
    const readCache=()=>unwrap(child.remote.unrealBridge.cacheStatus());
    const cleanupCache=options=>unwrap(child.remote.unrealBridge.cacheCleanup(options));
    const call=(method,options)=>unwrap(options===undefined?child.remote.unrealBridge[method]():child.remote.unrealBridge[method](options));
    const using=(sessionId,call)=>child.sessions.using(sessionId,{source:'unrealBridge'},async reference=>{const state=reference.binding.session.getSnapshot();if(state.openState!=='open')throw state.openError??new Error('对话尚未就绪');const result=await call();if(!result.ok)throw remoteError(result.error);return result.value;});
    const access={read:readCache,cleanup:cleanupCache,installer:Object.fromEntries([['status','uePluginStatus'],['inspect','uePluginInspect'],['download','uePluginDownload'],['install','uePluginInstall'],['cancel','uePluginCancel']].map(([key,method])=>[key,options=>call(method,options)])),embedding:{
      forSession:sessionId=>({
        context:async()=>sessionId?using(sessionId,()=>child.remote.unrealBridge.knowledgeContext(sessionId)):
          {project:null,reason:'请先打开对话，并在 Unreal Editor 面板绑定 UE 项目。',embedding:await call('embeddingStatus',{})},
        setCredential:options=>call('embeddingSetCredential',options),removeCredential:options=>call('embeddingRemoveCredential',options),test:options=>call('embeddingTest',options),
        ...Object.fromEntries(['wikiModels','wikiGenerate','wikiStatus','wikiCancel','wikiReview','wikiPublish'].map(method=>[method,options=>
          using(sessionId,()=>child.remote.unrealBridge[method](sessionId,options))])),
        ...Object.fromEntries(['build','cancel','resume','baseBuild','baseCancel'].map(action=>[action,options=>{
          if(!sessionId)throw new Error('请先打开绑定 UE 的对话。');
          return using(sessionId,()=>child.remote.unrealBridge.knowledgeAction(sessionId,{...options,action}));
        }])),
      }),
    }};
    publishCache(access);
    child.effect?.(()=>()=>{if(cacheAccess===access)publishCache(null);});
    child.slots.inject('conversation.input.dock',()=>child.slots.register({name:'conversation.input.dock',id:'unreal-bridge',order:20,inject:sessionId=>{
      let lastDiscovery=0;
      return {read:()=>using(sessionId,async()=>{
        if(Date.now()-lastDiscovery>=30000&&typeof child.remote.unrealBridge.knowledgeWorkspaceProjects==='function'){
          lastDiscovery=Date.now();await child.remote.unrealBridge.knowledgeWorkspaceProjects(sessionId).catch(()=>{});
        }
        return child.remote.unrealBridge.state(sessionId);
      }),bind:editorId=>using(sessionId,()=>child.remote.unrealBridge.bind(sessionId,editorId)),editAssetCandidates:options=>using(sessionId,()=>child.remote.unrealBridge.editAssetCandidates(sessionId,options))};
    }},UnrealDock));
  });
}
