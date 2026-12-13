import React,{useEffect,useRef,useState,useId} from 'react';
import {settingsColors} from './settings-ui.mjs';
const h=React.createElement;
const size=bytes=>`${(bytes/1024/1024).toFixed(1)} MiB`;

/** Global installer: usable before the first UE connection or conversation exists. */
export function UeInstallPanel({access,pickDirectory}){
  const id=useId(),alive=useRef(false),generation=useRef(0),edited=useRef(false);
  const [state,setState]=useState(null),[path,setPath]=useState(''),[plan,setPlan]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    alive.current=true;let stopped=false,timer;
    const poll=async()=>{
      try{const value=await access.status();if(stopped)return;setState(value);if(!edited.current&&value.lastProject)setPath(value.lastProject);}
      catch(error){if(!stopped)setError(error.message??String(error));}
      finally{if(!stopped)timer=setTimeout(poll,1000);}
    };
    void poll();return()=>{stopped=true;alive.current=false;clearTimeout(timer);};
  },[access]);
  const running=state?.job?.status==='running',disabled=busy||running||!state?.supported;
  const change=value=>{generation.current++;edited.current=true;setPath(value);setPlan(null);setError('');};
  const run=async action=>{
    setBusy(true);setError('');
    try{await action();if(alive.current)setState(await access.status());}
    catch(error){if(alive.current)setError(error.message??String(error));}
    finally{if(alive.current)setBusy(false);}
  };
  const inspect=()=>run(async()=>{
    const revision=generation.current;setPlan(null);
    const value=await access.inspect({projectPath:path});
    if(alive.current&&revision===generation.current)setPlan(value);
  });
  const choose=()=>run(async()=>{const selected=await pickDirectory();if(alive.current&&selected)change(selected);});
  const install=()=>run(async()=>{await access.install({planId:plan.planId});if(alive.current)setPlan(null);});
  const job=state?.job,result=job?.status==='completed'&&job.kind==='install'?job.result:null;
  return h('section',{'aria-label':'UE 插件安装',className:'ub-stack'},
    h('section',{className:'ub-card ub-stack'},
      h('div',null,h('h3',null,'UE 插件安装'),h('p',{className:'ub-subtitle'},'指定 UE 工程，将配套插件安装到工程的 Plugins 目录。首次安装无需连接 UE。')),
      state?h('div',null,h('p',null,`UE ${state.release.version} · Windows x64 · 源码包 ${size(state.release.size)}`),h('p',{className:'ub-field-hint'},`已验证引擎：UE ${state.release.testedEngine}。安装包不含 UE Binaries；安装后需要目标引擎及 C++ 构建工具编译。`)):h('p',{role:'status'},'正在读取安装服务…'),
      state&&!state.supported?h('p',{role:'alert'},'当前安装包仅支持 Windows x64。'):null,
      h('div',{className:'ub-field'},h('label',{htmlFor:`${id}-project`},'UE 项目'),
        h('div',{className:'ub-actions',style:{flexWrap:'nowrap'}},h('input',{id:`${id}-project`,type:'text',value:path,disabled:busy||running,spellCheck:false,placeholder:'D:\\UnrealProjects\\MyGame\\MyGame.uproject',onChange:event=>change(event.target.value)}),
          pickDirectory?h('button',{type:'button',disabled,onClick:choose,style:{whiteSpace:'nowrap'}},'选择目录'):null),
        h('p',{className:'ub-field-hint'},'填写 .uproject 或项目目录的绝对路径。安装前请关闭目标工程的 UE 编辑器。')),
      h('div',{className:'ub-actions'},
        h('button',{type:'button',disabled:disabled||!path.trim(),onClick:inspect},busy?'处理中…':'检查项目'),
        h('button',{type:'button',disabled,onClick:()=>run(()=>access.download())},state?.cached?'重新校验安装包':'仅下载安装包'),
        state?.cached?h('span',{className:'ub-field-hint'},'安装包已缓存，可供多个项目复用。'):null)),
    plan?h('section',{className:'ub-card ub-stack','aria-label':'安装预览'},
      h('h3',null,plan.projectName),
      h('p',null,`引擎：${plan.engine} · 已安装：${plan.installedVersion??'未安装'} → ${plan.releaseVersion}`),
      h('p',{style:{overflowWrap:'anywhere'}},`安装位置：${plan.target}`),
      h('p',{className:'ub-field-hint'},plan.installedVersion?'更新前会将旧插件备份至工程 Saved/DSHUnrealBridgeBackups，并保留知识配置和缓存。':'将创建项目插件目录并复制配套源码和运行文件。'),
      ...plan.warnings.map((warning,index)=>h('p',{key:index,className:'ub-field-hint'},warning)),
      h('div',{className:'ub-actions'},h('button',{type:'button',className:'ub-primary',disabled,onClick:install},plan.installedVersion?'备份并更新插件':state?.cached?'安装到此项目':'下载并安装到此项目'))):null,
    job?h('section',{className:'ub-card ub-stack','aria-label':'安装任务'},
      h('p',{role:job.status==='failed'?'alert':'status',style:job.status==='failed'?{color:settingsColors.error}:{}},job.message),
      running&&job.phase==='downloading'?h('div',null,h('progress',{'aria-label':'插件下载进度',max:job.totalBytes,value:job.receivedBytes,style:{width:'100%'}}),h('p',{className:'ub-field-hint'},`${size(job.receivedBytes)} / ${size(job.totalBytes)}`)):null,
      running&&job.cancellable?h('div',null,h('button',{type:'button',disabled:busy,onClick:()=>run(()=>access.cancel({jobId:job.id}))},'取消任务')):null,
      result?h('div',{className:'ub-stack',style:{overflowWrap:'anywhere'}},h('p',null,`已安装到：${result.target}`),result.backupPath?h('p',null,`旧插件备份：${result.backupPath}`):null,h('p',{className:'ub-field-hint'},'下一步：使用目标引擎编译项目 / 插件，再打开 UE。纯蓝图工程也需要先编译此 C++ 插件。'),...result.warnings.slice(1).map((warning,index)=>h('p',{key:index,className:'ub-field-hint'},warning))):null,
      job.backupPath?h('p',{style:{overflowWrap:'anywhere'}},`恢复用备份：${job.backupPath}`):null):null,
    error?h('p',{role:'alert',className:'ub-feedback',style:{color:settingsColors.error}},error):null);
}
