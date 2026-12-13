import path from 'node:path';
import {opendir,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {samePath,insidePath} from './project-context.mjs';
import {fail} from './protocol.mjs';
import {checkedFile,sanitizeWikiText,versionForAsset,verifyWikiAssets} from './wiki-evidence.mjs';
import {openSnapshot} from './snapshot-store.mjs';
import {createDefaultSourceRegistry} from '../unreal/DSHUnrealBridge/Tools/ProjectMemorySystem/dist/src/sources/sourceRegistry.js';
import {parseXls} from '../unreal/DSHUnrealBridge/Tools/ProjectMemorySystem/dist/src/sources/xlsParser.js';

// These are emergency resource ceilings, not sampling quotas. Reaching one is
// reported as incomplete coverage. All eligible modules participate in the plan.
const limits={entries:300000,files:20000,bytes:128*1024*1024,evidenceChars:16*1024*1024,fileBytes:16*1024*1024,partChars:6000};
const excluded=new Set(['binaries','intermediate','deriveddatacache','saved','node_modules','cache','generatedwiki','generated','dist','thirdparty','third-party','vendor','templates','samples','examples']);
const denied=/credential|secret|password|api[-_]?key|token[-_]?store|private[-_]?key/i;
const code=/\.(?:h|hh|hpp|hxx|inl|c|cc|cpp|cxx|cs|as|ush|usf)$/i;
const documents=/\.(?:md|txt|rst|adoc|proto|csv|tsv|docx|xlsx|xls|pdf)$/i;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const order=(a,b)=>a<b?-1:a>b?1:0;
const relative=(project,file)=>path.relative(project.projectRoot,file).replaceAll('\\','/');
const exclude=name=>name.startsWith('.')||name.startsWith('~$')||excluded.has(name.toLowerCase())||denied.test(name);

export function architectureKind(file,descriptor) {
  if(file===descriptor) return 'descriptor';
  if(file.split('/').some(exclude)||/\.(?:pb|generated)\.(?:h|cc|cpp)$/i.test(file)) return null;
  if(/^Plugins\/DSHUnrealBridge\//i.test(file)) return null;
  if(/\.uplugin$/i.test(file)&&/^Plugins\//i.test(file)) return 'descriptor';
  if(/^(?:Source|Script|Shaders)\//i.test(file)&&code.test(file)) return 'source';
  if(/^Plugins\/.+\/(?:Source|Script|Shaders)\/.+/i.test(file)&&code.test(file)) return 'source';
  if(/^(?:Config\/|Plugins\/.+\/Config\/).*\.ini$/i.test(file)) return 'config';
  if((/^(?:ProjectKnowledge|Docs)\//i.test(file)||/^README\./i.test(file))&&documents.test(file)) return 'document';
  return null;
}

function ownerOf(file,kind) {
  let match=/^(Plugins\/.+?\/Source\/([^/]+))(?:\/|$)/i.exec(file);
  if(match) return {key:match[1],name:match[2],topic:'cpp',category:'module'};
  match=/^(Source\/([^/]+))\//i.exec(file);
  if(match) return {key:match[1],name:match[2],topic:'cpp',category:'module'};
  if(/^Source\/[^/]+\.(?:Target|Build)\.cs$/i.test(file)) return {key:'project',name:'项目框架与配置',topic:'overview',category:'project'};
  match=/^((?:Plugins\/.+?\/)?Script)(?:\/([^/]+)\/)?/i.exec(file);
  if(match) {const key=match[2]?`${match[1]}/${match[2]}`:match[1];return {key,name:key,topic:'cpp',category:'script'};}
  if(kind==='source') return {key:path.posix.dirname(file),name:path.posix.dirname(file),topic:'cpp',category:'module'};
  if(kind==='document') return {key:`docs:${file}`,name:file,topic:'design',category:'document'};
  return {key:'project',name:'项目框架与配置',topic:'overview',category:'project'};
}

function decode(bytes) {
  const encoding=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':'utf-8';
  const text=new TextDecoder(encoding,{fatal:true}).decode(bytes);
  if(text.includes('\0')) fail('WIKI_SOURCE_INVALID','文本来源含二进制数据。');
  return text;
}

function descriptorOutline(text) {
  // UE descriptors may contain trailing commas. Only remove commas outside
  // quoted strings; a regex alone would corrupt descriptions containing ",]".
  let cleaned='',quoted=false,escaped=false;
  for(let index=0;index<text.length;index++) {
    const ch=text[index];
    if(!quoted&&ch===','&&/^\s*[}\]]/.test(text.slice(index+1))) continue;
    cleaned+=ch;
    if(escaped) {escaped=false;continue;}
    if(quoted&&ch==='\\') escaped=true;
    else if(ch==='"') quoted=!quoted;
  }
  const data=JSON.parse(cleaned);
  const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
  return sanitizeWikiText(JSON.stringify({
    ...pick(data,['FileVersion','EngineAssociation','FriendlyName','Description','Category','VersionName']),
    Modules:(data.Modules??[]).map(item=>pick(item,['Name','Type','LoadingPhase','AdditionalDependencies'])),
    Plugins:(data.Plugins??[]).map(item=>pick(item,['Name','Enabled','Optional'])),
  },null,2));
}

export function sourceOutline(text,file) {
  const lines=sanitizeWikiText(text).split('\n');
  if(/\.(?:Build|Target)\.cs$/i.test(file)) return lines.map((text,index)=>({text,line:index+1}));
  const rows=[];
  const structural=/^\s*(?:#\s*(?:include|define)|(?:class|struct|enum|namespace)\b|U(?:CLASS|STRUCT|ENUM|INTERFACE|FUNCTION|PROPERTY)\b|DECLARE_\w+|IMPLEMENT_\w+)|\b\w+::\w+\s*\(|\b(?:GetSubsystem|CreateDefaultSubobject|NewObject|SpawnActor|Broadcast|AddDynamic|AddUObject|Register\w*|Subscribe\w*|Listen\w*)\s*[<(]|^\s*(?:(?:virtual|static|inline|const|override|final|public|protected|private)\s+)*[\w:<>*&]+\s+[\w:~]+\s*\(/;
  for(let index=0;index<lines.length;index++) {
    const line=lines[index];
    if(!structural.test(line)) continue;
    // Preserve nearby declarations / comments, including split signatures and UPROPERTY types.
    for(let at=Math.max(0,index-1);at<=Math.min(lines.length-1,index+2);at++) {
      if(rows.at(-1)?.line>=at+1||!lines[at].trim()) continue;
      rows.push({text:lines[at],line:at+1});
    }
  }
  // Files without recognized declarations still participate, with a bounded
  // header rather than an invented role inferred from the filename.
  return rows.length?rows:lines.slice(0,12).map((text,index)=>({text,line:index+1}));
}

function chunks(rows,baseLocation={kind:'lines'}) {
  const parts=[];
  let text=[],lines=[],size=0;
  const flush=()=>{
    if(!text.length) return;
    parts.push({text:text.join('\n'),location:{...baseLocation,...(lines.length?{startLine:lines[0],endLine:lines.at(-1),lineNumbers:lines}:{})}});
    text=[];lines=[];size=0;
  };
  for(const row of rows) {
    // Split long physical lines as well; no silent tail loss.
    for(let offset=0;offset<row.text.length;offset+=limits.partChars-30) {
      const value=row.text.slice(offset,offset+limits.partChars-30);
      if(size+value.length+1>limits.partChars) flush();
      text.push(row.line?`L${row.line} ${value}`:value);
      if(row.line&&!lines.includes(row.line)) lines.push(row.line);
      size+=value.length+12;
    }
  }
  flush();return parts;
}

async function fileParts(file,kind,bytes) {
  if(kind==='descriptor') return chunks(descriptorOutline(decode(bytes)).split('\n').map(text=>({text})),{kind:'descriptor'});
  if(kind==='source') return chunks(sourceOutline(decode(bytes),file));
  if(kind==='config') {
    let section='';const rows=[];
    for(const [index,line] of sanitizeWikiText(decode(bytes)).split('\n').entries()) {
      const heading=/^\s*\[([^\]]+)\]/.exec(line);
      if(heading) section=heading[1];
      // Include custom reflected settings and class/asset bindings, not arbitrary
      // service endpoints or credentials from unrelated ini sections.
      if(/^\/Script\//i.test(section)&&(/Class|\/Game\/|\/Script\/|Map=|Subsystem|Policy|Plugin|Module/i.test(line)||heading)) rows.push({text:line,line:index+1});
    }
    return chunks(rows);
  }
  const ext=path.extname(file).toLowerCase();
  if(['.xlsx','.xls'].includes(ext)) {
    // Architecture needs the role/schema of each sheet and the named signal
    // families, not a model explanation of every numeric cell or format rule.
    const parsed=parseXls(bytes,{strict:false}),parts=[];
    for(const sheet of parsed.sheetNames) {
      const blocks=parsed.blocks.filter(block=>block.location.sheet===sheet);
      if(!blocks.length) continue;
      const header=blocks.slice(0,20).find(block=>/信号名称|Signal.?Name|功能名称|接口名称/i.test(block.text))??blocks[0];
      const columns=header.text.split('\t'),nameColumns=columns.map((name,index)=>/信号名称|Signal.?Name|功能名称|接口名称/i.test(name)?index:-1).filter(index=>index>=0);
      const names=[...new Set(blocks.flatMap(block=>{const values=block.text.split('\t');return nameColumns.map(index=>values[index]).filter(value=>value?.trim());}))];
      const indexes=[...new Set([0,1,2,...Array.from({length:8},(_,index)=>Math.floor(index*(blocks.length-1)/7))])].filter(index=>index<blocks.length);
      const text=`工作表：${sheet}\n非空行数：${blocks.length}\n范围：${blocks[0].location.range} 至 ${blocks.at(-1).location.range}\n表头：${header.text}\n功能/信号名称列（若识别到）：\n${names.join('\n')}\n代表行（用于识别资料职责，不能视为全部业务规则）：\n${indexes.map(index=>`${blocks[index].location.range}: ${blocks[index].text.slice(0,1800)}`).join('\n')}`;
      parts.push(...chunks(sanitizeWikiText(text).split('\n').map(text=>({text})),{kind:'sheet',sheet,range:`${blocks[0].location.startColumn}${blocks[0].location.startRow}:${blocks.at(-1).location.endColumn}${blocks.at(-1).location.endRow}`}));
    }
    return {parts,warnings:['表格用于架构归纳：覆盖全部工作表的结构与可识别名称列，单元格内容使用代表行，不代表逐行核验业务规则。']};
  }
  if(['.docx','.xlsx','.xls','.pdf'].includes(ext)) {
    const registry=createDefaultSourceRegistry();
    const provider=registry.findByExtension(ext);
    if(!provider) fail('WIKI_SOURCE_INVALID',`资料格式暂不可解析：${ext}`);
    const parsed=await provider.parse(file,bytes),parts=[];
    const blocks=parsed.blocks??[{text:parsed.text,location:{kind:'document'}}];
    for(const block of blocks) {
      const location=block.location??{};
      const sheet=location.sheet;
      const normalized={...location,...(location.startParagraph?{paragraph:location.startParagraph}:{}),...(location.pageNumber?{page:location.pageNumber}:{})};
      // Sheets are reference material: retain their names and schema as context
      // with each row so a batch cannot mistake a bare numeric cell for a rule.
      const prefix=sheet?`工作表 ${sheet}\n${location.headerText??''}\n`:'';
      parts.push(...chunks(sanitizeWikiText(prefix+block.text).split('\n').map(text=>({text})),normalized));
    }
    return {parts,warnings:parsed.metadata?.warning?[String(parsed.metadata.warning)]:[]};
  }
  return chunks(sanitizeWikiText(decode(bytes)).split('\n').map((text,index)=>({text,line:index+1})));
}

export async function collectArchitectureEvidence({project,snapshot,signal,onProgress=()=>{}}) {
  const descriptor=relative(project,project.projectFile),files=[{path:descriptor,kind:'descriptor'}],gaps=[],warnings=[];
  const coverage={mode:'architecture',capturedAt:new Date().toISOString(),files:0,assets:0,discoveredFiles:1,discoveryTruncated:false,budgetTruncated:false,modules:0,excluded:{},snapshot:{available:false,reason:'snapshot_missing'}};
  const countExcluded=reason=>coverage.excluded[reason]=(coverage.excluded[reason]??0)+1;
  const queue=['Source','Script','Shaders','Plugins','Config','ProjectKnowledge','Docs'];
  if(process.platform!=='win32') queue.push('docs');
  let entries=0;
  const add=(name)=>{const kind=architectureKind(name,descriptor);if(kind)files.push({path:name,kind});};
  // Root README is optional; absent files are not counted as missing coverage.
  try {for await(const entry of await opendir(project.projectRoot)) if(entry.isFile()&&/^readme\.(md|txt|rst|adoc)$/i.test(entry.name)) add(entry.name);}catch(error){throw error;}
  for(let at=0;at<queue.length;at++) {
    signal?.throwIfAborted();
    const directory=queue[at],absolute=path.join(project.projectRoot,directory);
    try {
      if(!samePath(await realpath(absolute),absolute)) {countExcluded('linked');continue;}
      for await(const entry of await opendir(absolute)) {
        if(++entries>limits.entries) {coverage.discoveryTruncated=true;break;}
        const name=`${directory}/${entry.name}`;
        if(exclude(entry.name)||/^Plugins\/DSHUnrealBridge(?:\/|$)/i.test(name)) {countExcluded(entry.name.toLowerCase());continue;}
        if(entry.isSymbolicLink()) {countExcluded('linked');continue;}
        if(entry.isDirectory()) {
          if(entry.name.toLowerCase()==='content') {countExcluded('binary_content_uses_snapshot');continue;}
          queue.push(name);
        } else if(entry.isFile()) add(name);
      }
    } catch(error) {
      if(['ENOENT','ENOTDIR'].includes(error.code)&&!directory.includes('/')) continue;
      gaps.push({path:directory,reason:'directory_unavailable'});
    }
    if(coverage.discoveryTruncated) break;
  }
  files.sort((a,b)=>a.path===descriptor?-1:b.path===descriptor?1:order(a.path,b.path));
  coverage.discoveredFiles=files.length;
  const evidence=[],groups=new Map();let bytesRead=0,chars=0;
  const addEvidence=(item,owner)=>{
    if(chars+item.text.length>limits.evidenceChars) {coverage.budgetTruncated=true;return false;}
    const row={...item,id:`e${evidence.length+1}`,owner:owner.key};
    evidence.push(row);chars+=item.text.length;
    if(!groups.has(owner.key)) groups.set(owner.key,{...owner,evidenceIds:[],files:[]});
    const group=groups.get(owner.key);group.evidenceIds.push(row.id);
    if(!group.files.includes(item.path)) group.files.push(item.path);
    return true;
  };
  for(const [index,file] of files.entries()) {
    signal?.throwIfAborted();
    if(index>=limits.files||bytesRead>=limits.bytes||coverage.budgetTruncated) {
      coverage.budgetTruncated=true;
      gaps.push(...files.slice(index).map(item=>({path:item.path,reason:'resource_limit'})));break;
    }
    const owner=ownerOf(file.path,file.kind);
    if(!groups.has(owner.key)) groups.set(owner.key,{...owner,evidenceIds:[],files:[]});
    try {
      const bytes=await checkedFile(project,file.path,null,signal,limits.fileBytes);bytesRead+=bytes.length;
      const parsed=await fileParts(file.path,file.kind,bytes),parts=Array.isArray(parsed)?parsed:parsed.parts;
      if(parsed.warnings?.length) warnings.push(...parsed.warnings.map(message=>`${file.path}: ${message}`));
      const version={sha256:hash(bytes)};
      let included=false;
      for(const part of parts) {
        if(!part.text.trim()) continue;
        if(!addEvidence({kind:file.kind,path:file.path,...part,version},owner)) {gaps.push({path:file.path,reason:'resource_limit'});break;}
        included=true;
      }
      if(included) coverage.files++;
      else if(file.kind!=='config') gaps.push({path:file.path,reason:'no_extractable_structure'});
      else countExcluded('config_without_architecture_bindings');
    } catch(error) {
      signal?.throwIfAborted();
      if(file.path===descriptor) throw error;
      gaps.push({path:file.path,reason:error.code==='WIKI_SOURCE_INVALID'?'unsupported_or_oversized':'read_or_parse_failed'});
    }
    onProgress({phase:'collecting',scannedFiles:index+1,totalFiles:files.length});
  }
  if(snapshot) {
    try {
      const store=await openSnapshot(project,snapshot);
      coverage.snapshot={available:true,assetCount:store.entries.size,excludedCount:store.manifest.excluded.length,complete:store.manifest.complete,generation:snapshot.generation,capturedAt:store.manifest.capturedAt,liveState:'not_verified'};
      for(const entry of [...store.entries.values()].sort((a,b)=>order(a.assetPath,b.assetPath))) {
        signal?.throwIfAborted();
        if(coverage.budgetTruncated) {gaps.push({path:entry.assetPath,reason:'resource_limit'});continue;}
        try {
          const asset=await store.read(entry),blueprint=asset.blueprint;
          const level=/World$/.test(entry.assetClass??'');
          const folder=entry.packageName.split('/').slice(0,4).join('/');
          const topic=level?'levels':blueprint?'blueprints':'assets';
          const owner={key:`assets:${topic}:${folder}`,name:folder,topic,category:'asset'};
          const fields={assetClass:entry.assetClass,coverage:entry.coverage,parentClass:blueprint?.parentClass,generatedClass:blueprint?.generatedClass,
            implementedInterfaces:blueprint?.implementedInterfaces,staticFunctionReferences:blueprint?.calledFunctions,
            graphs:blueprint?['eventGraphs','functions','macros','otherGraphs'].flatMap(key=>(blueprint[key]??[]).map(graph=>graph.name)):undefined,
            components:blueprint?.components?.map(item=>({name:item.name,class:item.class??item.componentClass})),
            variables:blueprint?.variables?.map(item=>({name:item.name,type:item.type})),
            dependencies:entry.dependencies.filter(value=>!value.startsWith('/Engine/'))};
          const text=sanitizeWikiText(JSON.stringify(fields,null,2));
          for(const part of chunks(text.split('\n').map(text=>({text})),{kind:'asset'}))
            addEvidence({kind:'asset',path:entry.assetPath,...part,version:versionForAsset(snapshot,entry)},owner);
          coverage.assets++;
        } catch(error) {signal?.throwIfAborted();gaps.push({path:entry.assetPath,reason:error.code??'snapshot_unavailable'});}
      }
      gaps.push(...store.manifest.excluded.map(item=>({path:item.assetPath??item.packageName??'asset',reason:item.reason??'snapshot_excluded'})));
    } catch(error) {signal?.throwIfAborted();coverage.snapshot={available:false,reason:error.code??'snapshot_unavailable'};}
  }
  if(!coverage.snapshot.available) warnings.push('UE 资产证据缺失：蓝图、关卡和资产归属不能视为全量覆盖。');
  coverage.modules=[...groups.values()].filter(group=>['module','script'].includes(group.category)).length;
  coverage.gaps=gaps.length;
  coverage.complete=!coverage.discoveryTruncated&&!coverage.budgetTruncated&&!gaps.length&&coverage.snapshot.available&&coverage.snapshot.complete;
  if(gaps.length) warnings.push(`${gaps.length} 个来源存在缺口；详见覆盖报告。`);
  if(coverage.discoveryTruncated||coverage.budgetTruncated) warnings.push('已达到工程采集资源上限；本次结果不是全量覆盖。');
  return {evidence,groups:[...groups.values()],coverage,gaps,warnings};
}

export async function verifyArchitectureEvidence({project,snapshot,evidence,signal}) {
  const descriptor=relative(project,project.projectFile),seen=new Set(),assets=[];
  for(const item of evidence) {
    signal?.throwIfAborted();
    if(item.kind==='asset') {if(!seen.has(item.path)) assets.push(item);seen.add(item.path);continue;}
    if(seen.has(item.path)) continue;seen.add(item.path);
    const file=path.resolve(project.projectRoot,item.path);
    if(!insidePath(project.projectRoot,file)||relative(project,file)!==item.path||!architectureKind(item.path,descriptor)) fail('WIKI_SOURCE_CHANGED',`来源无法验证：${item.path}`);
    try {
      if(hash(await checkedFile(project,item.path,null,signal,limits.fileBytes))!==item.version.sha256) fail('WIKI_SOURCE_CHANGED',`来源已变化：${item.path}`);
    } catch {signal?.throwIfAborted();fail('WIKI_SOURCE_CHANGED',`来源已变化或无法访问：${item.path}`);}
  }
  if(assets.length) await verifyWikiAssets({project,snapshot,evidence:assets,signal});
  return {verified:true};
}
