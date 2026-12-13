import {createHash} from 'node:crypto';
import {generateWikiPages,inspectWikiModelOutput} from './wiki-generation.mjs';
import {fail} from './protocol.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unique=items=>[...new Set(items)];
// A packing target for model requests, never an output/page length limit.
const batchTarget=36000;
const titles={overview:'项目架构与模块导航',cpp:'代码框架与功能归属',blueprints:'蓝图职责与扩展关系',levels:'关卡职责与启动入口',assets:'资产与配置关系',design:'架构设计与职责边界',rules:'业务功能规则',team:'团队开发约定'};
export const architectureSlug=key=>`architecture-${hash(key).slice(0,16)}`;
const slugFor=architectureSlug;
const escape=value=>String(value).replace(/[|\r\n]/g,' ');

function partition(items,sizeOf,limit=batchTarget) {
  const groups=[];let group=[],size=0;
  for(const item of items) {
    const length=sizeOf(item);
    if(group.length&&(size+length>limit||group.length>=80)) {groups.push(group);group=[];size=0;}
    group.push(item);size+=length;
  }
  if(group.length) groups.push(group);
  return groups;
}

function summaryEvidence(notes,byId) {
  return unique(notes.flatMap(note=>note.evidenceIds)).map(id=>{
    const item=byId.get(id);
    const location=item.location?Object.fromEntries(Object.entries(item.location).filter(([key])=>key!=='lineNumbers')):undefined;
    return {id,kind:item.kind,path:item.path,location,text:'原始来源定位；事实摘录见本轮带引用的摘要。'};
  });
}

const noteSize=(note,byId)=>JSON.stringify({title:note.title,body:note.body}).length+JSON.stringify(summaryEvidence([note],byId)).length;

// Split only the context sent to a later model request. The original generated
// page remains intact. All characters, ordering and original citation identities
// survive; long paragraphs and Unicode/citation boundaries are handled too.
export function splitArchitectureNotes(notes,byId,target=batchTarget) {
  const split=note=>{
    if(noteSize(note,byId)<=target||note.body.length<2) return [note];
    // Splitting citations can reduce a large metadata set too. If even one
    // indivisible source (or inherited references without local citations)
    // exceeds the target, leave it to the selected model's actual context budget.
    const localIds=unique([...note.body.matchAll(/\[(e\d+)\]/g)].map(match=>match[1]));
    if(localIds.length<2&&noteSize({...note,body:''},byId)>=target) return [note];
    let cut=Math.floor(note.body.length/2);
    const newline=note.body.lastIndexOf('\n',cut);
    if(newline>cut/2) cut=newline+1;
    const citationStart=note.body.lastIndexOf('[',cut-1);
    const citationEnd=note.body.indexOf(']',citationStart);
    if(citationStart>=0&&citationStart<cut&&citationEnd>=cut&&/^\[e\d+\]$/.test(note.body.slice(citationStart,citationEnd+1)))
      cut=citationEnd+1<note.body.length?citationEnd+1:citationStart;
    if(cut>0&&/[\uD800-\uDBFF]/.test(note.body[cut-1])) cut--;
    if(cut<=0||cut>=note.body.length) return [note];
    return [note.body.slice(0,cut),note.body.slice(cut)].flatMap(body=>{
      const ids=unique([...body.matchAll(/\[(e\d+)\]/g)].map(match=>match[1]));
      return split({...note,body,evidenceIds:ids.length?ids:note.evidenceIds});
    });
  };
  return notes.flatMap(split);
}

function combinePages(topic,title,parts) {
  return {topic,title,body:parts.map(part=>part.body).join('\n\n'),summary:parts.map(part=>compactArchitectureNote(part).body).join('\n'),
    evidenceIds:unique(parts.flatMap(part=>part.evidenceIds)),inputEvidenceIds:unique(parts.flatMap(part=>part.inputEvidenceIds??part.evidenceIds)),
    aliases:unique(parts.flatMap(part=>part.aliases??[])).slice(0,12)};
}

// A small downstream card is intentional: module pages retain the full prose.
// Models lacking summary support use complete cited lines, never another call.
export function compactArchitectureNote(note) {
  const text=note.summary||note.body,lines=text.split('\n').filter(line=>line.trim());
  const selected=[];let size=0;
  for(const line of lines) {
    if(size+line.length>1800) continue;
    selected.push(line);size+=line.length+1;
  }
  let body=selected.join('\n');
  let ids=unique([...body.matchAll(/\[(e\d+)\]/g)].map(match=>match[1]));
  if(!ids.length) {ids=note.evidenceIds.slice(0,3);body+=`\n完整功能说明见本模块页。${ids.map(id=>`[${id}]`).join('')}`;}
  return {...note,body,evidenceIds:ids};
}

const contentVersion=item=>item.kind==='asset'?{snapshotSha1:item.version?.snapshotSha1}:item.version;
const citationReplace=(text,ids)=>text.replace(/\[(e\d+)\]/g,(_match,id)=>`[${ids.get(id)??id}]`);

function dependencyVersions(groups,byId) {
  const owners=new Map(),versions=new Map();
  for(const group of groups) {
    versions.set(group.key,hash(group.evidenceIds.map(id=>{const row=byId.get(id);return [row.path,contentVersion(row),row.text];})));
    for(const id of group.evidenceIds) for(const match of byId.get(id).text.matchAll(/\b(?:class|struct|enum)\s+(?:\w+_API\s+)?([A-Za-z_]\w{3,})/g)) {
      const set=owners.get(match[1])??new Set();set.add(group.key);owners.set(match[1],set);
    }
  }
  return new Map(groups.map(group=>{
    const deps=new Set();
    for(const id of group.evidenceIds) for(const symbol of byId.get(id).text.match(/[A-Za-z_]\w{3,}/g)??[]) for(const owner of owners.get(symbol)??[]) if(owner!==group.key) deps.add(owner);
    return [group.key,[...deps].sort().map(key=>[key,versions.get(key)])];
  }));
}

// Each request gets local citation IDs. Inserting an unrelated file cannot
// invalidate every cached page merely by renumbering the collection's eN IDs.
export async function generateArchitectureWiki(llm,model,{bundle,project,input,signal,verify,cache=new Map(),onProgress=()=>{},onPage=()=>{}}) {
  const byId=new Map(bundle.evidence.map(item=>[item.id,item]));
  const pages=[],notes=[],selected=new Set(bundle.topics);
  let completed=0,reused=0,modelCalls=0,activeRequests=0;
  const groups=bundle.groups.filter(group=>group.evidenceIds.length);
  const sizeOfNote=note=>noteSize(note,byId);
  const dependencies=dependencyVersions(groups,byId);
  const failed=new AbortController();
  const requestSignal=signal?AbortSignal.any([signal,failed.signal]):failed.signal;
  async function parallel(items,run) {
    let cursor=0,firstError;
    const results=new Array(items.length);
    await Promise.all(Array.from({length:Math.min(3,items.length)},async()=>{
      while(cursor<items.length&&!firstError) {
        const index=cursor++;
        try {requestSignal.throwIfAborted();results[index]=await run(items[index],index);}
        catch(error) {if(!firstError){firstError=error;failed.abort(error);}}
      }
    }));
    if(firstError) throw firstError;
    return results;
  }
  const coverageKey={files:bundle.coverage.files,assets:bundle.coverage.assets,modules:bundle.coverage.modules,gaps:bundle.coverage.gaps,complete:bundle.coverage.complete,
    snapshotAvailable:bundle.coverage.snapshot?.available,snapshotComplete:bundle.coverage.snapshot?.complete};
  const report=extra=>onProgress({phase:'generating',completedUnits:completed,reusedUnits:reused,modelCalls,activeRequests,retryingFormat:false,repairAttempt:0,...extra});
  async function request(topic,title,task,evidence,context,{dependencies=[],global=false,inputIds=evidence.map(item=>item.id),primaryIds=[]}={}) {
    requestSignal.throwIfAborted();await verify();
    const localIds=new Map(evidence.map((item,index)=>[item.id,`e${index+1}`]));
    const originalIds=new Map([...localIds].map(([a,b])=>[b,a]));
    const coversPrimary=page=>!primaryIds.length||page.evidenceIds.some(id=>primaryIds.includes(originalIds.get(id)));
    const clean=evidence.map(({id,kind,path,location,text})=>({id:localIds.get(id),kind,path,
      location:location?Object.fromEntries(Object.entries(location).filter(([key])=>key!=='lineNumbers')):undefined,text}));
    const localContext=context?.map(note=>({...note,body:citationReplace(note.body,localIds)}));
    const coverage=global?coverageKey:{mode:'architecture',scope:'当前资料批次',files:unique(evidence.map(item=>item.path)).length};
    const key=hash(['architecture-v4',project,{provider:model.provider,model:model.model},topic,title,task,clean,evidence.map(item=>contentVersion(byId.get(item.id))),dependencies,coverage,localContext,input.focus??'']);
    let page=await cache.get(key);
    if(page) page=inspectWikiModelOutput(JSON.stringify({pages:[page]}),[topic],{architectureTask:task},clean).pages?.[0];
    if(page&&!coversPrimary(page)) page=undefined;
    report({currentUnit:title});
    if(page) reused++;
    else {
      activeRequests++;report({currentUnit:title});
      try {
        const result=await generateWikiPages(llm,model,{
          input:{focus:input.focus,architectureTask:task,architectureContext:localContext},
          evidence:{project,topics:[topic],coverage,warnings:[],evidence:clean},
          signal:requestSignal,verify,onRequest:()=>{modelCalls++;report({currentUnit:title});},
          onProgress:progress=>{if(progress.retryingFormat) report({currentUnit:title,retryingFormat:true,repairAttempt:progress.repairAttempt});},
        });
        page=result[0];
        if(!coversPrimary(page)) fail('WIKI_ARCHITECTURE_COVERAGE_INVALID',`“${title}”未引用当前模块的实现证据。`);
        await cache.set(key,page);
      } catch(error) {error.wikiUnit??=title;throw error;}
      finally {activeRequests--;}
    }
    completed++;report({currentUnit:title});
    return {...page,title,body:citationReplace(page.body,originalIds),...(page.summary?{summary:citationReplace(page.summary,originalIds)}:{}),
      evidenceIds:page.evidenceIds.map(id=>originalIds.get(id)),inputEvidenceIds:inputIds};
  }
  async function summarize(group,extras=[]) {
    const rows=group.evidenceIds.map(id=>byId.get(id));
    const parts=[];
    const units=[...rows.map(row=>({evidence:[row],context:[],primaryIds:[row.id]})),
      ...extras.map(compactArchitectureNote).map(note=>({evidence:summaryEvidence([note],byId),context:[{title:note.title,body:note.body}],primaryIds:[]}))];
    const batches=partition(units,unit=>JSON.stringify(unit).length);
    for(const batch of batches) {
      const context=batch.flatMap(unit=>unit.context);
      const evidence=[...new Map(batch.flatMap(unit=>unit.evidence).map(item=>[item.id,item])).values()];
      const primaryIds=new Set(batch.flatMap(unit=>unit.primaryIds));
      const page=await request(group.topic,group.name,
        `撰写 ${group.name}（${group.category}）的功能说明。说明职责、主要功能及承担者和协作入口。按功能组织，不写逐文件说明；本次可能只含模块的一部分，直接成文，不叙述生成批次，不重复展开其他部分。`,evidence,context,
        {dependencies:[dependencies.get(group.key),extras.map(note=>(note.inputEvidenceIds??note.evidenceIds).map(id=>{const row=byId.get(id);return [row.path,contentVersion(row)];}))],primaryIds:[...primaryIds],inputIds:unique([...evidence.map(item=>item.id),...extras.flatMap(note=>note.inputEvidenceIds??note.evidenceIds)])});
      if(primaryIds.size&&!page.evidenceIds.some(id=>primaryIds.has(id))) fail('WIKI_ARCHITECTURE_COVERAGE_INVALID',`“${group.name}”未引用当前模块的实现证据。`);
      parts.push(page);
    }
    return combinePages(group.topic,group.name,parts);
  }

  // Author material is processed first and can inform every owning module.
  // Reading uses the existing document parsers, without embeddings or a required
  // index rebuild; stale search hits cannot replace current source bytes.
  const documentNotes=await parallel(groups.filter(group=>group.category==='document'||group.category==='project'),group=>summarize(group));
  notes.push(...documentNotes);
  const moduleNotes=await parallel(groups.filter(group=>!['document','project'].includes(group.category)&&(selected.has(group.topic)||selected.has('overview'))),async group=>{
    const terms=unique([group.name,...group.files.map(file=>file.split('/').at(-1).replace(/\.[^.]+$/,''))]).filter(term=>term.length>3);
    const relevant=documentNotes.map(note=>({note,score:terms.reduce((sum,term)=>sum+Number(note.body.toLowerCase().includes(term.toLowerCase())),0)}))
      .filter(item=>item.score>0).sort((a,b)=>b.score-a.score).slice(0,2).map(item=>item.note);
    const note=await summarize(group,relevant);
    const page={...note,slug:slugFor(group.key),title:`${group.name}：职责与功能归属`,topic:group.topic};
    if(selected.has(group.topic)) {pages.push(page);await onPage(page);}
    return page;
  });
  notes.push(...moduleNotes);

  const allNotes=notes.length?notes:[{title:'工程范围',body:`项目来源 [${bundle.evidence[0].id}]。`,evidenceIds:[bundle.evidence[0].id]}];
  await parallel(bundle.topics,async topic=>{
    const chosen=['overview','cpp'].includes(topic)?allNotes:topic==='design'||topic==='rules'||topic==='team'?documentNotes:notes.filter(note=>note.topic===topic||note.topic==='overview');
    const relevant=chosen.length?chosen:allNotes.slice(0,1);
    if(topic==='cpp') {
      const cards=(moduleNotes.filter(note=>note.topic==='cpp').length?moduleNotes.filter(note=>note.topic==='cpp'):relevant).map(compactArchitectureNote);
      const page={topic,slug:'architecture-cpp',title:titles.cpp,body:cards.map(note=>`## ${note.title}\n\n${note.body}${note.slug?`\n\n[查看完整职责与功能归属](${note.topic}-${note.slug}.md)`:''}`).join('\n\n'),
        evidenceIds:unique(cards.flatMap(note=>note.evidenceIds)),inputEvidenceIds:unique(cards.flatMap(note=>note.inputEvidenceIds??note.evidenceIds))};
      pages.push(page);await onPage(page);return;
    }
    const parts=[];
    for(const batch of partition(splitArchitectureNotes(relevant.map(compactArchitectureNote),byId),sizeOfNote)) {
      parts.push(await request(topic,titles[topic],
        `撰写“${titles[topic]}”的一部分。重点是整体框架、模块职责、功能承担者及跨模块关系。${topic==='rules'?'仅收录产品功能规则，开发规范属于团队约定。':''}明确本领域证据缺口，不编造运行时行为。`,
        summaryEvidence(batch,byId),batch.map(({title,body})=>({title,body})),{global:true,
          inputIds:unique(batch.flatMap(note=>note.inputEvidenceIds??note.evidenceIds)),
          dependencies:batch.map(note=>(note.inputEvidenceIds??note.evidenceIds).map(id=>{const row=byId.get(id);return [row.path,contentVersion(row)];}))}));
    }
    const note=combinePages(topic,titles[topic],parts);
    const page={...note,slug:`architecture-${topic}`,title:titles[topic],topic};
    pages.push(page);await onPage(page);
  });
  const source=bundle.evidence.find(item=>item.kind==='descriptor')??bundle.evidence[0];
  const generated=new Map(pages.map(page=>[page.slug,page]));
  const rows=bundle.groups.map(group=>{
    const page=generated.get(slugFor(group.key));
    const link=page?`[${escape(group.name)}](${page.topic}-${page.slug}.md)`:escape(group.name);
    return `| ${link} | ${group.category} | ${group.files.length} | ${page?'已生成':!group.evidenceIds.length?'缺少可用证据':group.category==='document'||group.category==='project'?'已纳入归纳':selected.has('overview')?'已纳入总览，未单列页面':'未选择此类别'} |`;
  });
  const gaps=bundle.gaps.map(item=>`- \`${escape(item.path)}\`：${escape(item.reason)}`);
  const coveragePage={topic:bundle.topics.includes('overview')?'overview':bundle.topics[0],slug:'architecture-coverage',title:'架构 Wiki 导航与覆盖报告',evidenceIds:[source.id],
    body:`## 范围与阅读方式\n\n本 Wiki 说明项目框架、模块职责、功能承担者和协作关系；不逐行解释代码。项目范围 [${source.id}]。\n\n采集 ${bundle.coverage.files}/${bundle.coverage.discoveredFiles} 个文件、${bundle.coverage.assets} 个资产、${bundle.coverage.modules} 个代码/脚本模块。代码采用跨文件结构提取，不代表全部函数行为已验证。资产为已保存静态快照，不代表运行时状态。\n\n${bundle.coverage.complete?'采集范围内未发现来源缺口；生成内容仍需审核。':'存在未覆盖或未验证资料，不能将本次结果视为完整覆盖。'}\n\n## 模块与资料导航\n\n| 模块或资料 | 类别 | 证据文件数 | 状态 |\n|---|---|---:|---|\n${rows.join('\n')}\n\n## 覆盖缺口\n\n${bundle.warnings.map(warning=>`- ${escape(warning)}`).join('\n')}\n${gaps.join('\n')||'- 无单项来源缺口记录。'}\n\n## 排除范围\n\n${Object.entries(bundle.coverage.excluded).filter(([reason])=>!['generatedwiki','dshunrealbridge'].includes(reason.toLowerCase())).map(([reason,count])=>`- ${escape(reason)}：${count} 项`).join('\n')||'- 无其他排除项。'}\n- 生成的 Wiki、桥接插件及其缓存不作为来源。\n`};
  pages.unshift(coveragePage);await onPage(coveragePage);
  return [coveragePage,...pages.filter(page=>page!==coveragePage).sort((a,b)=>a.slug.localeCompare(b.slug))];
}
