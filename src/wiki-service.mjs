import {createHash,randomUUID} from 'node:crypto';
import {link,lstat,mkdir,open,readdir,rename,unlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {checkCachePath,projectKnowledgeRoot} from './project-cache.mjs';
import {fail} from './protocol.mjs';
import {collectWikiEvidence,verifyWikiEvidence} from './wiki-evidence.mjs';
import {wikiTopics} from './wiki-protocol.mjs';
import {generateWikiPages,listWikiModels,wikiGenerationError} from './wiki-generation.mjs';
import {generateArchitectureWiki,architectureSlug} from './wiki-architecture-generation.mjs';
import {WikiGenerationCache} from './wiki-cache.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const lifetime=2*60*60*1000;
const maxSessions=32;
const generationTimeout=300000;
const authorTopics=new Set(['design','rules','team']);
const marker=/\n<!-- dsh-generated-wiki-v1:[a-f0-9]{64} -->\r?\n$/;
const hash=value=>createHash('sha256').update(value).digest('hex');
const wikiPath=(topic,slug)=>`ProjectKnowledge/GeneratedWiki/${topic}-${slug}.md`;
const unique=values=>[...new Set(values)];
const scopeKey=project=>`${project.projectId}:${project.descriptorHash}:${project.editorId}:${project.bindingVersion}`;

function publicCitation({id,kind,path,location,section,graph}) {
  return {id,kind,path,...(location?{location}:{}),...(section?{section}:{}),...(graph?{graph}:{})};
}

function citationText(citation) {
  const {location}=citation;
  let position='';
  if (location?.startLine) position=`第 ${location.startLine}${location.endLine>location.startLine?`–${location.endLine}`:''} 行`;
  else if (location?.lineNumbers?.length) position=`第 ${location.lineNumbers.join('、')} 行`;
  else if (location?.page) position=`第 ${location.page} 页`;
  else if (location?.paragraph) position=`第 ${location.paragraph} 段`;
  else if (location?.sheet) position=[location.sheet,location.range].filter(Boolean).join(' ');
  return [citation.path,citation.section,citation.graph,position].filter(Boolean).join(' · ').replace(/[\r\n`]/g,' ');
}

function renderPage({slug,topic,title,body,aliases=[]},sources) {
  const metadata={
    id:`generated-wiki/${topic}/${slug}`,title,type:topic,status:'draft',aliases:unique(aliases),
    sources:unique(sources.filter(source=>source.kind!=='asset').map(source=>source.path)),
    assets:unique(sources.filter(source=>source.kind==='asset'&&source.path.startsWith('/')).map(source=>source.path)),
  };
  const header=Object.entries(metadata).map(([key,value])=>`${key}: ${JSON.stringify(value)}`).join('\n');
  const citations=sources.map(source=>`- [${source.id}] \`${citationText(source)}\``).join('\n');
  const caveat=authorTopics.has(topic)&&!sources.some(source=>source.kind==='document')
    ? '\n> 待补充：本页引用未包含作者提供的设计、业务或团队文档。请将推断作为待核实内容。\n' : '';
  return `---\n${header}\n---\n# ${title}\n${caveat}\n${body.replace(/\r\n?/g,'\n')}\n\n## 来源\n\n${citations}\n`;
}

function ownedBytes(relativePath,markdown) {
  // Keep frontmatter first so existing Wiki parsers continue to recognize it.
  const digest=hash(`${relativePath}\0${markdown}`);
  return `${markdown}\n<!-- dsh-generated-wiki-v1:${digest} -->\n`;
}

async function targetState(file,relativePath) {
  try {
    await checkCachePath(file);
    const info=await lstat(file);
    if (!info.isFile()) return {protected:true,revision:null};
    const handle=await open(file,'r');
    let bytes;
    try {
      const sameFile=stat=>stat.isFile()&&stat.dev===info.dev&&stat.ino===info.ino&&stat.size===info.size&&stat.mtimeMs===info.mtimeMs&&stat.ctimeMs===info.ctimeMs;
      if (!sameFile(await handle.stat())) return {protected:true,revision:null};
      // Inspect the ownership trailer first. Ordinary Markdown files need not be loaded.
      const trailer=Buffer.alloc(Math.min(info.size,128));
      const tail=await handle.read(trailer,0,trailer.length,info.size-trailer.length);
      if (tail.bytesRead!==trailer.length||!marker.test(trailer.toString('utf8')))
        return {protected:true,revision:null};
      bytes=Buffer.alloc(info.size);
      let offset=0;
      while (offset<bytes.length) {
        const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
        if (!bytesRead) return {protected:true,revision:null};
        offset+=bytesRead;
      }
      if (!sameFile(await handle.stat())||!sameFile(await lstat(file))) return {protected:true,revision:null};
    } finally {await handle.close();}
    const raw=bytes.toString('utf8').replace(/\r\n/g,'\n');
    const markdown=raw.replace(marker,'');
    const managed=raw===ownedBytes(relativePath,markdown);
    return {protected:!managed,revision:hash(bytes),...(managed?{markdown}:{})};
  } catch (error) {
    if (error.code==='ENOENT') return {protected:false,revision:null};
    if (['ENOTDIR','KNOWLEDGE_CACHE_BOUNDARY'].includes(error.code)) return {protected:true,revision:null};
    throw error;
  }
}

function disposition(target,markdown) {
  if (target.protected) return 'protected';
  if (target.revision===null) return 'new';
  return target.markdown===markdown?'unchanged':'update';
}

export class WikiService {
  constructor(knowledge) {
    this.knowledge=knowledge;
    this.sessions=new Map();
    this.activeSessions=new Set();
    this.activeTargets=new Set();
    this.generationTasks=new Map();
    this.closed=false;
  }

  async scope(agent,input,signal) {
    const {knowledge}=this;
    const sessionId=agent.session.id;
    if (this.closed||knowledge.closed) fail('KNOWLEDGE_CLOSED','知识服务正在关闭。');
    const binding=knowledge.binding(sessionId);
    const project=await knowledge.resolver.bound(agent,{projectHandle:input?.projectHandle,signal});
    const assertCurrent=()=>{
      signal?.throwIfAborted();
      if (this.closed||knowledge.closed) fail('KNOWLEDGE_CLOSED','知识服务正在关闭。');
      knowledge.assertBinding(sessionId,binding);
      if (input?.bindingVersion!==undefined&&input.bindingVersion!==project.bindingVersion)
        fail('INSTANCE_CHANGED','UE 绑定已变化，请在当前工程重新开始。');
    };
    const verify=async()=>{
      assertCurrent();
      const current=await knowledge.resolver.bound(agent,{projectHandle:project.projectHandle,signal});
      if (scopeKey(current)!==scopeKey(project)) fail('WIKI_SOURCE_CHANGED','UE 工程描述符已变化，请重新采集 Wiki 证据。');
      assertCurrent();
    };
    assertCurrent();
    return {sessionId,project,key:scopeKey(project),verify,assertCurrent};
  }

  session(scope) {
    const now=Date.now();
    for (const [id,entry] of this.sessions) {
      if (entry.expiresAt<=now&&!this.generationTasks.has(id)) this.sessions.delete(id);
    }
    const entry=this.sessions.get(scope.sessionId);
    return entry?.key===scope.key&&(entry.expiresAt>now||this.generationTasks.has(scope.sessionId))?entry:null;
  }

  retain(scope,entry) {
    this.sessions.delete(scope.sessionId);
    while (this.sessions.size>=maxSessions) {
      const id=[...this.sessions.keys()].find(id=>!this.activeSessions.has(id));
      if (id===undefined) fail('WIKI_BUSY','Wiki 草稿服务繁忙，请稍后重试。');
      this.sessions.delete(id);
    }
    this.sessions.set(scope.sessionId,{...entry,key:scope.key,expiresAt:Date.now()+lifetime});
  }

  async exclusive(sessionId,operation) {
    this.assertIdle(sessionId);
    this.activeSessions.add(sessionId);
    try {return await operation();} finally {this.activeSessions.delete(sessionId);}
  }

  assertIdle(sessionId) {
    if (this.activeSessions.has(sessionId)||this.activeSessions.size>=4)
      fail('WIKI_BUSY','Wiki 任务正在执行，请稍后重试。');
  }

  assetTask(project,signal) {
    return (tool,args)=>this.knowledge.runWorker({project,request:{tool,arguments:args}},
      {signal,timeoutMs:this.knowledge.bridge.config.knowledgeTimeoutMs});
  }

  async architectureEvidence(scope,input,signal,job) {
    const {project,sessionId}=scope,notes=[];
    const editor=this.knowledge.bridge.editors.get(project.editorId);
    // A full-generation click includes preparation of saved-package evidence.
    // It never saves dirty assets or modifies project content.
    if(editor?.capabilities.includes('ue_snapshot_export_v1')) {
      const exportId=randomUUID();let started=false;
      const action=(tool,args,usingSignal=signal)=>this.knowledge.snapshots.action({project,sessionId,args:{tool,arguments:args},signal:usingSignal,verify:scope.verify});
      try {
        job.phase='snapshot';
        // The editor may accept the request just before our signal/binding check
        // rejects its response. Retain the request ID for cancellation then too.
        started=true;
        let state=await action('snapshot_export_start',{requestId:exportId});
        const deadline=Date.now()+15*60*1000;
        while(['running','queued'].includes(state.status)) {
          if(Date.now()>deadline) fail('WIKI_SNAPSHOT_TIMEOUT','准备资产快照超时。');
          await delay(800,undefined,{signal});
          state=await action('snapshot_export_status',{jobId:exportId});
        }
        if(state.status!=='succeeded') fail('WIKI_SNAPSHOT_UNAVAILABLE','资产快照导出未完成。');
        await action('snapshot_import',{jobId:exportId});started=false;
      } catch(error) {
        // Cancel only the export we started, never an unrelated editor job.
        if(started) {
          try {
            const current=this.knowledge.binding(sessionId);
            if(current.editorId===project.editorId&&current.version===project.bindingVersion)
              await this.knowledge.snapshots.action({project,sessionId,args:{tool:'snapshot_export_cancel',arguments:{jobId:exportId}},signal:AbortSignal.timeout(5000),verify:()=>this.knowledge.assertBinding(sessionId,current)});
          } catch {}
        }
        signal.throwIfAborted();await scope.verify();
        notes.push('本次未能更新 UE 快照，继续收集源码与资料；资产缺口会列入覆盖报告。');
      }
    }
    job.phase='collecting';
    let snapshot;
    try {snapshot=await this.knowledge.snapshots.current(project);} catch {notes.push('已导入的 UE 快照已失效。');}
    const data=await this.knowledge.runWorker({project,request:{tool:'wiki_architecture_collect_internal',arguments:{snapshot}}},
      {signal,timeoutMs:300000,onProgress:progress=>Object.assign(job,progress)});
    await scope.verify();
    return {id:randomUUID(),topics:unique(input.topics??wikiTopics),...data,warnings:[...notes,...data.warnings]};
  }

  async prepareEvidence(scope,{topics=wikiTopics,...input},signal,{limitToolResponse=true}={}) {
    const selectedTopics=unique(topics);
    const data=await collectWikiEvidence({
      project:scope.project,snapshots:this.knowledge.snapshots,fs:this.knowledge.getService('fs'),
      input:{...input,topics:selectedTopics},signal,verify:scope.assertCurrent,runAssetTask:this.assetTask(scope.project,signal),
      limitToolResponse,
    });
    await scope.verify();
    return {id:randomUUID(),topics:selectedTopics,...data};
  }

  async collect(agent,input,signal) {
    return this.exclusive(agent.session.id,async()=>{
      const scope=await this.scope(agent,input,signal);
      const bundle=await this.prepareEvidence(scope,input,signal);
      this.retain(scope,{...this.session(scope),evidence:bundle});
      return {evidenceId:bundle.id,...this.promptEvidence(scope,bundle)};
    });
  }

  promptEvidence(scope,bundle) {
    return {project:scope.project.name,topics:bundle.topics,coverage:bundle.coverage,warnings:bundle.warnings,
      evidence:bundle.evidence.map(item=>({...publicCitation(item),text:item.text}))};
  }

  async stage(agent,{evidenceId,pages},signal) {
    return this.exclusive(agent.session.id,async()=>{
      const scope=await this.scope(agent,{},signal);
      const bundle=this.session(scope)?.evidence;
      if (bundle?.id!==evidenceId) fail('WIKI_EVIDENCE_EXPIRED','证据已过期或不属于当前 UE 绑定，请重新采集。');
      return this.storeDraft(scope,bundle,pages);
    });
  }

  async storeDraft(scope,bundle,pages,{incremental=false}={}) {
    const byId=new Map(bundle.evidence.map(item=>[item.id,item]));
    const slugs=new Set(),staged=[];let unchangedPages=0,changedPages=0,protectedPages=0;
    for (const page of pages) {
      scope.assertCurrent();
      if (slugs.has(page.slug)) fail('WIKI_PAGE_DUPLICATE',`页面标识重复：${page.slug}`);
      slugs.add(page.slug);
      if (!bundle.topics.includes(page.topic)) fail('WIKI_TOPIC_NOT_SELECTED',`此草稿未采集该主题：${page.topic}`);
      const ids=unique(page.evidenceIds);
      const inline=unique([...page.body.matchAll(/\[(e\d+)\]/g)].map(match=>match[1]));
      if (!inline.length||ids.some(id=>!byId.has(id))||inline.some(id=>!ids.includes(id)))
        fail('WIKI_CITATION_INVALID','草稿正文须使用 [e1] 一类的证据编号，且仅可引用此轮采集中的 evidenceIds。');
      if (/^(?:---\s*\n|#\s+)/.test(page.body)||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(page.body))
        fail('WIKI_BODY_INVALID','正文应直接填写 Markdown 内容。页面标题与元数据由宿主生成。');
      const architecture=bundle.coverage.mode==='architecture';
      const localIds=new Map(ids.map((id,index)=>[id,architecture?`e${index+1}`:id]));
      const sources=ids.map(id=>({...byId.get(id),id:localIds.get(id)}));
      const verificationSources=unique(page.inputEvidenceIds??ids).map(id=>byId.get(id));
      if(verificationSources.some(source=>!source)) fail('WIKI_CITATION_INVALID','Wiki 输入来源已变化，请重新生成。');
      const relativePath=wikiPath(page.topic,page.slug);
      const markdown=renderPage({...page,body:page.body.replace(/\[(e\d+)\]/g,(_match,id)=>`[${localIds.get(id)}]`)},sources);
      const target=await targetState(path.join(scope.project.projectRoot,relativePath),relativePath);
      const action=disposition(target,markdown);
      if(action==='unchanged') {unchangedPages++;if(incremental) continue;}
      else if(action==='protected') protectedPages++;else changedPages++;
      staged.push({slug:page.slug,topic:page.topic,title:page.title,relativePath,markdown,sources,verificationSources,architecture,
        expectedRevision:target.revision,expectedProtected:target.protected,published:false});
    }
    await scope.verify();
    const update={incremental,changedPages,unchangedPages,protectedPages};
    const draft={draftId:randomUUID(),createdAt:new Date().toISOString(),coverage:bundle.coverage,warnings:bundle.warnings,pages:staged,update};
    this.retain(scope,{...this.session(scope),evidence:bundle,draft});
    return {draftId:draft.draftId,...update,pages:staged.map(({slug,topic,title,relativePath})=>({slug,topic,title,relativePath}))};
  }

  async retiredPages(scope,bundle) {
    // Incomplete discovery cannot prove removal. Retire owned pages through a
    // reviewable replacement, leaving manually maintained project files intact.
    if(bundle.coverage.discoveryTruncated||bundle.coverage.budgetTruncated||bundle.gaps.length) return [];
    const directory=path.join(scope.project.projectRoot,'ProjectKnowledge','GeneratedWiki');
    await checkCachePath(directory);
    let entries;try {entries=await readdir(directory,{withFileTypes:true});} catch(error) {if(error.code==='ENOENT')return [];throw error;}
    const current=new Set(bundle.groups.map(group=>architectureSlug(group.key)));
    const source=bundle.evidence.find(item=>item.kind==='descriptor')??bundle.evidence[0],pages=[];
    for(const entry of entries) {
      const match=/^(cpp|blueprints|levels|assets)-(architecture-[a-f0-9]{16})\.md$/.exec(entry.name);
      if(!match||!entry.isFile()||!bundle.topics.includes(match[1])||current.has(match[2])) continue;
      if(match[1]!=='cpp'&&!bundle.coverage.snapshot?.complete) continue;
      const relativePath=`ProjectKnowledge/GeneratedWiki/${entry.name}`;
      const target=await targetState(path.join(directory,entry.name),relativePath);
      if(target.protected||!target.markdown) continue;
      let title=entry.name;try{title=JSON.parse(/^title: (.+)$/m.exec(target.markdown)?.[1]);}catch{}
      pages.push({topic:match[1],slug:match[2],title,body:`## 当前状态\n\n本次完整盘点中已找不到此模块或资产分组，可能已移除或改名。原功能说明已停止沿用，请从架构导航查找当前实现。工程范围 [${source.id}]。`,evidenceIds:[source.id]});
    }
    return pages;
  }

  async models(agent,input) {
    const scope=await this.scope(agent,input);
    const llm=this.knowledge.getService('llm');
    const preferred=agent.options??agent.session.requestHeader?.()?.config
      ??this.knowledge.getService('agentDefaultModel')?.currentSelection?.();
    const catalog=await listWikiModels(llm,{preferred});
    await scope.verify();
    return catalog;
  }

  async generate(agent,{requestId,modelId,projectHandle,bindingVersion,...input}) {
    if(input.incremental&&input.mode!=='architecture') fail('WIKI_UPDATE_MODE','增量更新需要全工程架构模式。');
    const bindingInput={projectHandle,bindingVersion};
    const scope=await this.scope(agent,bindingInput);
    const prior=this.session(scope);
    const fingerprint=hash(JSON.stringify({modelId,...input}));
    if (prior?.job?.jobId===requestId) {
      if (prior.requestFingerprint!==fingerprint) fail('WIKI_REQUEST_CONFLICT','该请求编号已用于不同的 Wiki 参数。');
      return {job:{...prior.job}};
    }
    this.assertIdle(scope.sessionId);
    const job={jobId:requestId,status:'running',phase:'collecting',incremental:input.incremental===true,startedAt:new Date().toISOString()};
    const control=new AbortController();
    const architecture=input.mode==='architecture';
    const deadline=architecture?null:AbortSignal.timeout(generationTimeout);
    const signal=deadline?AbortSignal.any([control.signal,deadline]):control.signal;
    const bindingChanged=()=>{
      try {scope.assertCurrent();} catch (error) {control.abort(error);}
    };
    const bridge=this.knowledge.bridge;
    this.retain(scope,{...prior,job,requestFingerprint:fingerprint});
    bridge.on('change',bindingChanged);
    const completedPages=[];let fullBundle;
    const task=this.exclusive(scope.sessionId,async()=>{
      try {
        const active=await this.scope(agent,bindingInput,signal);
        if (active.key!==scope.key) fail('INSTANCE_CHANGED','UE 绑定已变化。');
        const llm=this.knowledge.getService('llm');
        const {models}=await listWikiModels(llm,{signal});
        const model=models.find(option=>option.id===modelId);
        if (!model) fail('WIKI_MODEL_UNAVAILABLE','所选模型已不可用，请刷新模型列表后重试。');
        job.modelLabel=model.label;
        const bundle=architecture?await this.architectureEvidence(active,input,signal,job):await this.prepareEvidence(active,input,signal,{limitToolResponse:false});
        fullBundle=bundle;
        job.phase='generating';
        const pages=architecture?await generateArchitectureWiki(llm,model,{
          bundle,project:active.project.name,input,signal,verify:active.verify,
          cache:new WikiGenerationCache(active.project,{writable:this.knowledge.bridge.config.allowWrites!==false}),
          onProgress:progress=>Object.assign(job,progress),onPage:page=>{completedPages.push(page);job.completedPages=completedPages.length;},
        }):await generateWikiPages(llm,model,{
          input,evidence:this.promptEvidence(active,bundle),signal,verify:active.verify,
          onProgress:progress=>Object.assign(job,progress),
        });
        job.phase='staging';
        if(architecture&&input.incremental) pages.push(...await this.retiredPages(active,bundle));
        const {draftId,changedPages,unchangedPages,protectedPages}=await this.storeDraft(active,bundle,pages,input);
        Object.assign(job,{draftId,changedPages,unchangedPages,protectedPages});
        job.status='succeeded';
      } catch (error) {
        const terminalStatus=control.signal.aborted?'cancelled':'failed';
        if (!control.signal.aborted) {
          job.error=deadline?.aborted
            ?{code:'WIKI_GENERATION_TIMEOUT',message:'生成 Wiki 超时，请缩小范围或选择其他模型。'}
            :wikiGenerationError(error);
          if(architecture&&(error.wikiUnit||job.currentUnit)) job.error.message=`“${error.wikiUnit||job.currentUnit}”：${job.error.message}`;
        }
        if(architecture&&completedPages.length&&fullBundle) {
          try {
            const active=await this.scope(agent,bindingInput);
            if(active.key===scope.key) {
              const {draftId}=await this.storeDraft(active,{...fullBundle,coverage:{...fullBundle.coverage,complete:false,partial:true},warnings:[...fullBundle.warnings,'生成未完成：仅保留已完成页面。成功批次已缓存，重试或重启后可复用未变化的内容。']},completedPages,input);
              job.draftId=draftId;job.partial=true;
            }
          } catch {}
        }
        job.status=terminalStatus;
      } finally {
        job.finishedAt=new Date().toISOString();
        const entry=this.sessions.get(scope.sessionId);
        if(entry?.job===job) entry.expiresAt=Date.now()+lifetime;
        bridge.off('change',bindingChanged);
        this.generationTasks.delete(scope.sessionId);
      }
    });
    this.generationTasks.set(scope.sessionId,{task,control,job});
    return {job:{...job}};
  }

  async generationStatus(agent,input) {
    const scope=await this.scope(agent,input);
    const job=this.session(scope)?.job;
    return {job:job&&(!input.jobId||job.jobId===input.jobId)?{...job}:null};
  }

  async cancelGeneration(agent,input) {
    const scope=await this.scope(agent,input);
    const job=this.session(scope)?.job;
    if (job?.jobId!==input.jobId) fail('WIKI_JOB_NOT_FOUND','未找到此 Wiki 生成任务。');
    const running=this.generationTasks.get(scope.sessionId);
    if (running?.job===job) {
      running.control.abort();
      await running.task;
    }
    return {job:{...job}};
  }

  async dispose() {
    this.closed=true;
    const tasks=[...this.generationTasks.values()];
    for (const {control} of tasks) control.abort();
    await Promise.allSettled(tasks.map(({task})=>task));
  }

  async review(agent,input,signal) {
    const scope=await this.scope(agent,input,signal),draft=this.session(scope)?.draft;
    const writable=this.knowledge.bridge.config.allowWrites!==false;
    if (!draft) return {draft:null,writable};
    const pages=await Promise.all(draft.pages.map(async page=>{
      const {slug,topic,title,relativePath,markdown,sources,published}=page;
      const target=await targetState(path.join(scope.project.projectRoot,relativePath),relativePath);
      const changed=target.revision!==page.expectedRevision||target.protected!==page.expectedProtected;
      const action=changed?'protected':disposition(target,markdown);
      return {slug,topic,title,relativePath,markdown,sources:sources.map(publicCitation),published,
        disposition:action,...(action==='update'?{previousMarkdown:target.markdown}:{})};
    }));
    await scope.verify();
    if (this.session(scope)?.draft!==draft) return {draft:null,writable};
    return {writable,draft:{...draft,pages}};
  }

  async publish(agent,{draftId,slug,...input},signal) {
    return this.exclusive(agent.session.id,async()=>{
      this.assertWritable();
      const scope=await this.scope(agent,input,signal);
      const draft=this.session(scope)?.draft;
      const page=draft?.draftId===draftId?draft.pages.find(item=>item.slug===slug):null;
      if (!page) fail('WIKI_DRAFT_EXPIRED','Wiki 草稿已过期或已更新，请重新打开预览。');
      const file=path.join(projectKnowledgeRoot(scope.project),'GeneratedWiki',path.basename(page.relativePath));
      const key=`${scope.project.projectId}/${page.relativePath}`;
      if (this.activeTargets.has(key)) fail('WIKI_BUSY','另一对话正在保存此 Wiki 页面。');
      this.activeTargets.add(key);
      try {return await this.savePage(scope,page,file,signal);} finally {this.activeTargets.delete(key);}
    });
  }

  assertWritable() {
    if (this.knowledge.bridge.config.allowWrites===false) fail('READ_ONLY','已关闭项目知识写入。');
  }

  async savePage(scope,page,file,signal) {
    const checkTarget=async()=>{
      const target=await targetState(file,page.relativePath);
      if (target.revision!==page.expectedRevision||target.protected!==page.expectedProtected)
        fail('WIKI_TARGET_CHANGED','目标 Wiki 页面在预览后已变化，请重新生成草稿。');
      if (target.protected) fail('WIKI_TARGET_PROTECTED','目标页面含手工内容或已被编辑，请保留原文并选用其他页面标识。');
      return target;
    };
    const target=await checkTarget();
    if (page.published) return {relativePath:page.relativePath,disposition:'unchanged'};
    if(page.architecture) {
      const evidence=page.verificationSources??page.sources;
      const snapshot=evidence.some(source=>source.kind==='asset')?await this.knowledge.snapshots.current(scope.project):null;
      await this.knowledge.runWorker({project:scope.project,request:{tool:'wiki_architecture_verify_internal',arguments:{snapshot,evidence}}},{signal,timeoutMs:300000});
    } else await verifyWikiEvidence({project:scope.project,snapshots:this.knowledge.snapshots,fs:this.knowledge.getService('fs'),
      evidence:page.sources,signal,verify:scope.assertCurrent,runAssetTask:this.assetTask(scope.project,signal)});
    if (target.markdown===page.markdown) {
      await scope.verify();
      this.assertWritable();
      await checkTarget();
      scope.assertCurrent();
      page.published=true;
      return {relativePath:page.relativePath,disposition:'unchanged'};
    }
    const directory=path.dirname(file);
    await checkCachePath(directory);
    await mkdir(directory,{recursive:true});
    await checkCachePath(directory);
    const temporary=path.join(directory,`.wiki-${randomUUID()}.tmp`);
    const bytes=ownedBytes(page.relativePath,page.markdown);
    let createdTemporary=false;
    try {
      await writeFile(temporary,bytes,{flag:'wx'});
      createdTemporary=true;
      await scope.verify();
      await checkTarget();
      scope.assertCurrent();
      this.assertWritable();
      if (target.revision===null) {
        try {await link(temporary,file);} catch (error) {
          if (error.code==='EEXIST') fail('WIKI_TARGET_CHANGED','目标 Wiki 页面在预览后已创建。');
          throw error;
        }
      } else {
        await rename(temporary,file);
        createdTemporary=false;
      }
      page.published=true;
      page.expectedRevision=hash(bytes);
      return {relativePath:page.relativePath,disposition:target.revision===null?'created':'updated'};
    } finally {
      if (createdTemporary) await unlink(temporary).catch(()=>{});
    }
  }
}
