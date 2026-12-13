import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,readFile,writeFile,readdir,lstat,stat,open,rename,rm,cp,copyFile} from 'node:fs/promises';
import {resolve,join,dirname,basename,extname,parse,relative,isAbsolute} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import releaseManifest from './ue-release.json' with {type:'json'};
import {extractUeArchive} from './ue-archive.mjs';
import {fetchReleaseArchive,githubCredential} from './github-release-download.mjs';

const execFileAsync=promisify(execFile);
const hash=value=>createHash('sha256').update(value).digest('hex');
const missing=error=>error.code==='ENOENT';
const exists=async path=>{try{return await lstat(path);}catch(error){if(missing(error))return null;throw error;}};
const normalized=path=>resolve(path).toLowerCase();
const abortCheck=signal=>signal?.throwIfAborted();
const fail=message=>{throw new Error(message);};
async function digest(path){const sum=createHash('sha256');for await(const data of createReadStream(path))sum.update(data);return sum.digest('hex');}
async function jsonFile(path){if((await stat(path)).size>1024*1024)fail(`配置文件过大：${path}`);return JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));}

/** Reject junctions as well as symlinks before creating or replacing project paths. */
export async function assertPlainPath(path){
  const full=resolve(path),root=parse(full).root;
  let current=root;
  for(const part of relative(root,full).split(/[\\/]/).filter(Boolean)){
    current=join(current,part);const info=await exists(current);
    if(info?.isSymbolicLink())fail(`路径包含符号链接或目录联接，请使用实际工程路径：${current}`);
    if(!info)return;
  }
}
async function assertPlainTree(path,signal){
  const info=await exists(path);if(!info)return;
  abortCheck(signal);if(info.isSymbolicLink())fail(`插件中包含链接，无法安全备份：${path}`);
  if(info.isDirectory())for(const item of await readdir(path))await assertPlainTree(join(path,item),signal);
}

export async function runningUnrealProjects(){
  const script="$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -Filter \"Name = 'UnrealEditor.exe' OR Name = 'UnrealEditor-Cmd.exe' OR Name = 'UE4Editor.exe' OR Name = 'UE4Editor-Cmd.exe'\" | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress";
  try{
    const {stdout}=await execFileAsync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:15000,maxBuffer:1024*1024});
    if(!stdout.trim())return [];const data=JSON.parse(stdout);return Array.isArray(data)?data:[data];
  }catch{fail('无法检查 UE 运行状态，请稍后重试。');}
}

export class UeInstaller {
  constructor({stateDir,release=releaseManifest,fetchImpl=globalThis.fetch,getCredential=githubCredential,processes=runningUnrealProjects,platform=process.platform,arch=process.arch,move=rename}={}){
    this.release=release;this.fetch=fetchImpl;this.getCredential=getCredential;this.processes=processes;this.platform=platform;this.arch=arch;this.move=move;
    this.root=resolve(stateDir,'ue-installer');this.archive=join(this.root,release.fileName);
    if(!/^[\w.-]+\.zip$/.test(release.fileName)||!/^[a-f0-9]{64}$/.test(release.sha256)||!Number.isSafeInteger(release.size)||release.size<1||release.size>128*1024*1024)fail('UE 发布清单无效。');
    this.job=null;this.pending=null;this.controller=null;this.cached=false;this.lastProject='';this.plans=new Map();this.closed=false;
  }
  async init(){
    if(!this.initializing)this.initializing=(async()=>{
      await assertPlainPath(this.root);await mkdir(this.root,{recursive:true});
      await assertPlainPath(this.archive);
      const info=await exists(this.archive);
      this.cached=!!info?.isFile()&&info.size===this.release.size&&await digest(this.archive)===this.release.sha256;
      try{this.lastProject=(await jsonFile(join(this.root,'last-project.json'))).projectPath??'';}catch{}
    })();
    await this.initializing;
  }
  supported(){return this.platform===this.release.platform&&this.arch===this.release.arch;}
  async status(){await this.init();return {release:this.release,supported:this.supported(),cached:this.cached,lastProject:this.lastProject,job:this.job?structuredClone(this.job):null};}
  async checkRunning(projectPath){
    for(const process of await this.processes()){
      const command=process.CommandLine;
      const args=typeof command==='string'?[...command.matchAll(/(?:"[^"]*"|[^\s"])+/g)].map(match=>match[0].replaceAll('"','').replace(/^-project=/i,'')):[];
      const projects=args.filter(arg=>/\.uproject$/i.test(arg));
      if(projects.length===0)fail('检测到无法识别工程的 UE 编辑器进程，请关闭该实例后重试。');
      if(projects.some(path=>normalized(path)===normalized(projectPath)||basename(path).toLowerCase()===basename(projectPath).toLowerCase()&&!isAbsolute(path)))fail('请先关闭目标项目的 UE 编辑器，再安装或更新插件。');
    }
  }
  async project(input){
    if(!this.supported())fail('当前安装包仅支持 Windows x64。');
    let path=input.trim().replace(/^"(.*)"$/,'$1');
    if(!isAbsolute(path)||path.includes('\0'))fail('请输入 .uproject 文件或项目目录的绝对路径。');
    path=resolve(path);await assertPlainPath(path);
    const info=await exists(path);if(!info)fail('项目路径不存在。');
    if(info.isDirectory()){
      const files=(await readdir(path)).filter(name=>/\.uproject$/i.test(name));
      if(files.length!==1)fail(files.length?'目录中存在多个工程，请填写具体 .uproject 文件路径。':'目录中没有 .uproject 文件。');
      path=join(path,files[0]);await assertPlainPath(path);
    }else if(!info.isFile()||extname(path).toLowerCase()!=='.uproject')fail('请选择 .uproject 文件或项目目录。');
    const project=await jsonFile(path);
    if(!project||typeof project!=='object'||Array.isArray(project)||!Number.isInteger(project.FileVersion))fail('无效的 .uproject 文件。');
    const engine=String(project.EngineAssociation??'未指定'),version=/^(\d+)\.(\d+)/.exec(engine);
    if(version&&(Number(version[1])!==5||Number(version[2])<8))fail('此插件依赖 UE 5.8 的 MCP 模块，目标工程引擎版本不兼容。');
    const projectRoot=dirname(path),target=join(projectRoot,'Plugins','DSHUnrealBridge');
    for(const directory of [target,join(projectRoot,'Saved')])await assertPlainPath(directory);
    const targetInfo=await exists(target);let installed=null;
    if(targetInfo){
      if(!targetInfo.isDirectory()||!await exists(join(target,'DSHUnrealBridge.uplugin')))fail('目标目录不是可识别的 DSHUnrealBridge 插件，已停止安装。');
      await assertPlainPath(join(target,'DSHUnrealBridge.uplugin'));
      const descriptor=await jsonFile(join(target,'DSHUnrealBridge.uplugin'));
      installed={version:String(descriptor.VersionName??'未知'),descriptor};
    }
    if(await exists(join(projectRoot,'Plugins','AgentProjectGraph','AgentProjectGraph.uplugin')))fail('工程仍安装旧 AgentProjectGraph 插件，请先迁移或停用旧插件后重试。');
    await this.checkRunning(path);
    const warnings=['这是源码安装包；安装后需使用目标引擎和 C++ 构建工具编译插件。'];
    if(!version||engine!==this.release.testedEngine&&!engine.startsWith(this.release.testedEngine+'.'))warnings.push('引擎为自定义或尚未验证的版本，请确认包含 ModelContextProtocol、ToolsetRegistry 等依赖模块。');
    if(project.Plugins?.some(plugin=>plugin.Name==='DSHUnrealBridge'&&plugin.Enabled===false))warnings.push('工程配置禁用了 DSHUnrealBridge，编译后还需在 UE 插件管理器中启用。');
    const fingerprint=hash(JSON.stringify({project,installed,mtime:targetInfo?.mtimeMs??null}));
    return {projectPath:path,projectRoot,projectName:basename(path,'.uproject'),target,engine,installedVersion:installed?.version??null,warnings,fingerprint};
  }
  async inspect({projectPath}){
    await this.init();const plan=await this.project(projectPath);
    for(const [id,value] of this.plans)if(value.expires<Date.now())this.plans.delete(id);
    if(this.plans.size>=20)this.plans.delete(this.plans.keys().next().value);
    const planId=randomUUID();this.plans.set(planId,{...plan,expires:Date.now()+10*60*1000});
    const {fingerprint,...publicPlan}=plan;
    return {...publicPlan,planId,releaseVersion:this.release.version};
  }
  start(kind,plan){
    if(this.closed)fail('安装服务已停止，请重新打开设置页。');
    if(this.pending)fail('已有下载或安装任务正在执行。');
    if(!this.supported())fail('当前安装包仅支持 Windows x64。');
    this.controller=new AbortController();const signal=this.controller.signal;
    this.job={id:randomUUID(),kind,phase:'starting',status:'running',message:'准备安装包…',receivedBytes:0,totalBytes:this.release.size,cancellable:true,projectPath:plan?.projectPath??null};
    this.pending=(async()=>{
      try{
        await this.init();
        // Validate the selected project before any network work, and again before replacing files.
        if(plan)await this.validatePlan(plan);
        await this.download(signal);
        abortCheck(signal);
        const result=plan?await this.installProject(plan,signal):{archivePath:this.archive};
        Object.assign(this.job,{status:'completed',phase:'completed',message:plan?'插件文件已安装，请使用目标引擎编译后打开项目。':'安装包已下载并通过 SHA256 校验。',result,cancellable:false});
      }catch(error){Object.assign(this.job,{status:signal.aborted?'cancelled':'failed',phase:'finished',message:signal.aborted?'任务已取消。':error.message,cancellable:false});}
      finally{this.pending=null;this.controller=null;}
    })();
    return {jobId:this.job.id};
  }
  downloadStart(){return this.start('download');}
  installStart({planId}){
    const plan=this.plans.get(planId);
    if(!plan||plan.expires<Date.now())fail('项目检查已过期，请重新检查项目。');
    const started=this.start('install',plan);this.plans.delete(planId);return started;
  }
  cancel({jobId}){
    if(this.job?.id!==jobId)fail('任务已变化，请刷新状态。');
    if(!this.job.cancellable)return {cancelled:false};
    this.controller?.abort(new Error('已取消。'));return {cancelled:true};
  }
  async validatePlan(plan){const current=await this.project(plan.projectPath);if(current.fingerprint!==plan.fingerprint)fail('工程或已安装插件在检查后发生变化，请重新检查项目。');return current;}
  async download(signal){
    abortCheck(signal);await assertPlainPath(this.archive);
    if(this.cached){
      this.update('verifying','正在校验缓存安装包…');
      try{if(await digest(this.archive)===this.release.sha256){abortCheck(signal);return;}}catch(error){if(!missing(error))throw error;}
      this.cached=false;
    }
    this.update('downloading','正在下载 UE 插件…');
    const timeout=AbortSignal.timeout(5*60*1000),fetchSignal=AbortSignal.any([signal,timeout]);
    const response=await fetchReleaseArchive(this.release,{fetchImpl:this.fetch,signal:fetchSignal,getCredential:this.getCredential});
    if(!response.ok){await response.body?.cancel();fail(response.status===404?'此版本的 UE 发布包尚未上传到 GitHub Releases。':`下载失败（HTTP ${response.status}），请稍后重试。`);}
    const length=response.headers.get('content-length');
    if(length&&Number(length)!==this.release.size){await response.body?.cancel();fail('下载文件大小与发布清单不一致。');}
    const temporary=join(this.root,`.download-${randomUUID()}`),file=await open(temporary,'wx');
    let size=0;const sum=createHash('sha256');
    try{
      for await(const chunk of response.body){abortCheck(fetchSignal);size+=chunk.length;if(size>this.release.size)fail('下载文件超过发布清单大小。');sum.update(chunk);await file.writeFile(chunk);this.job.receivedBytes=size;}
      if(size!==this.release.size||sum.digest('hex')!==this.release.sha256)fail('下载文件的 SHA256 或大小不匹配，请重试。');
      await file.close();abortCheck(signal);await assertPlainPath(this.archive);await rename(temporary,this.archive);this.cached=true;
    }finally{await file.close();await rm(temporary,{force:true});}
  }
  update(phase,message){Object.assign(this.job,{phase,message});}
  async installProject(plan,signal){
    const project=await this.validatePlan(plan),saved=join(project.projectRoot,'Saved'),work=join(saved,'DSHUnrealBridgeInstaller');
    await assertPlainPath(work);await mkdir(work,{recursive:true});
    const lock=join(work,'install.lock');let lockFile;
    try{lockFile=await open(lock,'wx');}catch(error){if(error.code==='EEXIST')fail(`另一个安装任务正在使用此工程。若此前程序异常退出，请确认没有安装任务后删除：${lock}`);throw error;}
    let stage,backup=null,oldMoved=false,committed=false;
    try{
      await lockFile.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));
      stage=join(work,`.stage-${randomUUID()}`);await mkdir(stage);
      const stagedPlugin=join(stage,'DSHUnrealBridge');await mkdir(stagedPlugin);
      this.update('extracting','正在解压并检查插件文件…');
      const extracted=await extractUeArchive(this.archive,stagedPlugin,{signal,maxBytes:this.release.unpackedSize,maxFiles:this.release.fileCount});
      if(extracted.fileCount!==this.release.fileCount||extracted.unpackedSize!==this.release.unpackedSize)fail('解压文件清单与发布版本不一致。');
      const descriptor=await jsonFile(join(stagedPlugin,'DSHUnrealBridge.uplugin'));
      if(descriptor.VersionName!==this.release.version)fail('压缩包中的 UE 插件版本不匹配。');
      for(const file of ['Runtime/Win64/node.exe','Tools/knowledge-worker.mjs','Tools/ProjectGraph/dist/src/commands/buildGraph.js','Tools/ProjectMemorySystem/dist/src/commands/buildMemory.js','Source/DSHUnrealBridge/DSHUnrealBridge.Build.cs'])if(!(await exists(join(stagedPlugin,file)))?.isFile())fail(`安装包缺少必需文件：${file}`);
      abortCheck(signal);
      this.update('preserving','正在保留项目知识配置和缓存…');
      await assertPlainTree(project.target,signal);
      const oldConfig=join(project.target,'Config','Knowledge','ProjectMemory.project.json');
      if(await exists(oldConfig))await copyFile(oldConfig,join(stagedPlugin,'Config','Knowledge','ProjectMemory.project.json'));
      const oldCache=join(project.target,'Cache');
      if(await exists(oldCache))await cp(oldCache,join(stagedPlugin,'Cache'),{recursive:true,force:false,errorOnExist:true,filter:()=>{abortCheck(signal);return true;}});
      await this.validatePlan(plan);abortCheck(signal);
      await assertPlainPath(project.target);await mkdir(dirname(project.target),{recursive:true});
      if(await exists(project.target)){
        backup=join(saved,'DSHUnrealBridgeBackups',`${Date.now()}-${randomUUID()}`,'DSHUnrealBridge');
        await assertPlainPath(backup);await mkdir(dirname(backup),{recursive:true});
      }
      // No cancellation inside the short rename transaction; failed replacement restores the old directory.
      abortCheck(signal);this.job.cancellable=false;this.update('installing','正在备份并安装插件…');
      if(backup){await this.move(project.target,backup);oldMoved=true;}
      try{await this.move(stagedPlugin,project.target);committed=true;}
      catch(error){
        if(oldMoved)try{await this.move(backup,project.target);oldMoved=false;}catch(rollback){fail(`安装失败且自动恢复失败。原插件保存在 ${backup}。${rollback.message}`);}
        throw error;
      }
      this.lastProject=project.projectPath;
      try{await writeFile(join(this.root,'last-project.json'),JSON.stringify({projectPath:this.lastProject}));}catch{}
      return {projectPath:project.projectPath,target:project.target,version:this.release.version,backupPath:backup,requiresBuild:true,warnings:project.warnings};
    }finally{
      // Cleanup is limited to the unique staging directory created by this invocation.
      if(stage&&dirname(stage)===work&&basename(stage).startsWith('.stage-'))await rm(stage,{recursive:true,force:true}).catch(()=>{});
      await lockFile.close();await rm(lock,{force:true});
      if(oldMoved&&!committed)this.job.backupPath=backup;
    }
  }
  async dispose(){this.closed=true;if(this.job?.cancellable)this.controller?.abort(new Error('安装服务已停止。'));await this.pending;}
}
