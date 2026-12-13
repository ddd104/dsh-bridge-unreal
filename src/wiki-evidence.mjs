import path from 'node:path';
import {createHash} from 'node:crypto';
import {lstat,open,opendir,realpath} from 'node:fs/promises';
import {insidePath,localTarget,samePath} from './project-context.mjs';
import {fail} from './protocol.mjs';
import {openSnapshot} from './snapshot-store.mjs';

const maxFiles = 12, maxAssets = 8, maxText = 1250, maxBundle = 22000;
const maxFileBytes = 1024 * 1024, maxScanEntries = 2400, maxScanDirs = 240, maxAutomaticReads = 28;
const order = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const projectRelative = (root,file) => path.relative(root,file).replaceAll('\\','/');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fileAccessErrors = new Set(['ENOENT','ENOTDIR','EACCES','EPERM','FS_NOT_FOUND','FS_NOT_DIRECTORY','FS_PERMISSION_DENIED','FS_SANDBOX_DENIED']);
const sourceErrors = new Set([...fileAccessErrors,'WIKI_SOURCE_INVALID','WIKI_SOURCE_CHANGED']);
const unavailableAssetErrors = new Set(['KNOWLEDGE_CACHE_BOUNDARY','KNOWLEDGE_TIMEOUT','KNOWLEDGE_RUNTIME_UNAVAILABLE','KNOWLEDGE_WORKER_EXIT']);
const excludedDirs = new Set(['binaries','intermediate','deriveddatacache','saved','node_modules','cache','generated','generatedwiki','runtime','dist','thirdparty']);
const deniedName = /credential|secret|password|api[-_]?key|token[-_]?store|private[-_]?key/i;
const privateKeyStart = /-----BEGIN (?:[A-Z ]{1,48} )?PRIVATE KEY-----/;
const privateKeyEnd = /-----END (?:[A-Z ]{1,48} )?PRIVATE KEY-----/;
const secretLine = /credentials?|secret(?:s|[_-]?key)?|password|api[_\s-]?key|(?:access|auth|session|refresh)[_\s-]?token|\btoken\s*["']?\s*[:=]|\b(?:Authorization|Bearer)\b|\b(?:sk[-_][\w-]{16,}|gh[pousr]_[\w-]{16,}|AKIA[A-Z\d]{16})\b|\b[a-z][\w+.-]{0,30}:\/\/[^\s:/@]{1,128}:[^\s@]{1,256}@/i;
const safeIdentifier = /^[\p{L}\p{M}\p{N}_./+:-]+$/u;
const ueAssetPath = /^\/[\p{L}\p{M}\p{N}_-]+(?:\/[\p{L}\p{M}\p{N}_-]+)+(?:\.[\p{L}\p{M}\p{N}_-]+)?$/u;
const sourceFile = /\.(?:h|hh|hpp|hxx|inl|c|cc|cpp|cxx|cs|as|ush|usf)$/i;
const documentFile = /\.(?:md|txt|rst|adoc)$/i;
const configSections = new Map([
  ['/script/enginesettings.gamemapssettings',new Set(['gamedefaultmap','editorstartupmap','serverdefaultmap','transitionmap','globaldefaultgamemode','globaldefaultservergamemode','gameinstanceclass'])],
  ['/script/enginesettings.generalprojectsettings',new Set(['projectname','projectversion'])],
]);

function pathKind(relative, descriptor) {
  if(relative === descriptor) return 'descriptor';
  const segments = relative.toLowerCase().split('/');
  const [root, plugin, ...rest] = segments;
  if(root === 'plugins') {
    if(plugin === 'dshunrealbridge' || !rest.length) return null;
    const name = rest.at(-1);
    const folders = rest.slice(0,-1);
    if(name.endsWith('.uplugin')) return 'descriptor';
    if(folders.some(folder => ['source','script','shaders'].includes(folder)) && sourceFile.test(name)) return 'source';
    if(folders.includes('config') && name.endsWith('.ini')) return 'config';
    return null;
  }
  if(['source','script','shaders'].includes(root) && sourceFile.test(relative)) return 'source';
  if(root === 'config' && /(?:^|\/)default[^/]+\.ini$/i.test(relative)) return 'config';
  if(['projectknowledge','docs'].includes(root) && documentFile.test(relative)) return 'document';
  if(/^readme\.(md|txt|rst|adoc)$/i.test(relative)) return 'document';
  return null;
}

function excludedSegment(value) {
  return value.startsWith('.') || excludedDirs.has(value.toLowerCase()) || deniedName.test(value);
}

function normalizeFilePath(raw,descriptor) {
  if(typeof raw !== 'string' || !raw.length || raw.length > 512 || /[\x00-\x1f:\u007f<>|?*]/.test(raw))
    fail('WIKI_SOURCE_INVALID','知识来源必须是项目内的相对文本文件路径。');
  const relative = raw.replaceAll('\\','/');
  if(relative.split('/').some(part => !part || (relative !== descriptor && excludedSegment(part)) || /[. ]$/.test(part)
    || /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(part)) || !pathKind(relative,descriptor))
    fail('WIKI_SOURCE_INVALID',`该路径不在 Wiki 来源范围内：${relative}`);
  return relative;
}

export async function checkedFile(project,relative,fs,signal,maxBytes=maxFileBytes) {
  const file = path.resolve(project.projectRoot,relative);
  if(!insidePath(project.projectRoot,file) || !samePath(await realpath(file),file))
    fail('WIKI_SOURCE_INVALID',`不读取越界或链接来源：${relative}`);
  if(fs) {
    const target = await localTarget(fs,file,signal);
    if(target.info?.type !== 'file' || !samePath(target.path,file))
      fail('WIKI_SOURCE_INVALID',`宿主无法验证文本来源：${relative}`);
  }
  const before = await lstat(file,{bigint:true});
  if(!before.isFile() || before.size > BigInt(maxBytes))
    fail('WIKI_SOURCE_INVALID',`来源必须是普通文件，且大小不得超过 ${maxBytes} 字节：${relative}`);
  const handle = await open(file,'r');
  try {
    const opened = await handle.stat({bigint:true});
    const sameFile = info => info.dev === before.dev && info.ino === before.ino && info.size === before.size && info.mtimeNs === before.mtimeNs && info.ctimeNs === before.ctimeNs;
    if(!sameFile(opened)) fail('WIKI_SOURCE_CHANGED',`读取期间来源发生变化：${relative}`);
    const bytes = Buffer.alloc(Number(opened.size));
    let size = 0;
    while(size < bytes.length) {
      signal?.throwIfAborted();
      const {bytesRead} = await handle.read(bytes,size,bytes.length-size,size);
      if(!bytesRead) break;
      size += bytesRead;
    }
    if(size !== bytes.length || !sameFile(await handle.stat({bigint:true})) || !sameFile(await lstat(file,{bigint:true})) || !samePath(await realpath(file),file))
      fail('WIKI_SOURCE_CHANGED',`读取期间来源发生变化：${relative}`);
    return bytes;
  } finally { await handle.close(); }
}

export function shortString(value,max=100) {
  return typeof value === 'string' && value.length <= 2048 && !secretLine.test(value) && !privateKeyStart.test(value)
    ? value.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,max) : undefined;
}

function structuredText(value,limit=maxText) {
  const properties = Object.entries(value).filter(([,item]) => item !== undefined && (!Array.isArray(item) || item.length));
  const lines = [];
  let size = 0;
  for(const [key,item] of properties) {
    const prefix = `${key}: `;
    if(Array.isArray(item)) {
      let selected = '';
      for(const entry of item) {
        const word = typeof entry === 'string' ? entry : JSON.stringify(entry);
        const appended = selected ? `${selected}, ${word}` : word;
        if(size + prefix.length + appended.length + 1 > limit) break;
        selected = appended;
      }
      if(!selected) continue;
      lines.push(prefix+selected);
    } else {
      const line = prefix+(typeof item === 'string' ? item : JSON.stringify(item));
      if(size + line.length + 1 > limit) continue;
      lines.push(line);
    }
    size += lines.at(-1).length + 1;
  }
  return lines.join('\n');
}

function descriptorText(text) {
  let value;
  try { value = JSON.parse(text); }
  catch { fail('WIKI_SOURCE_INVALID','UE 工程或插件描述文件无法解析。'); }
  if(!value || typeof value !== 'object' || Array.isArray(value)) fail('WIKI_SOURCE_INVALID','UE 描述文件必须为 JSON 对象。');
  const identity = item => typeof item === 'string' && safeIdentifier.test(item) && !secretLine.test(item) ? item.slice(0,100) : undefined;
  const modules = Array.isArray(value.Modules) ? value.Modules.slice(0,14).map(item => {
    const name = identity(item?.Name);
    return name && [name,identity(item.Type),identity(item.LoadingPhase)].filter(Boolean).join(' / ');
  }).filter(Boolean) : [];
  const plugins = Array.isArray(value.Plugins) ? value.Plugins.slice(0,20).map(item => {
    const name = identity(item?.Name);
    return name && (typeof item.Enabled === 'boolean' ? `${name} (${item.Enabled ? 'enabled' : 'disabled'})` : name);
  }).filter(Boolean) : [];
  return {text:structuredText({FileVersion:Number.isInteger(value.FileVersion) ? value.FileVersion : undefined,
    EngineAssociation:identity(value.EngineAssociation),Modules:modules,Plugins:plugins,VersionName:identity(value.VersionName)}) || 'UE project or plugin descriptor.',location:{kind:'descriptor'}};
}

function configText(text) {
  const selected = [];
  let section = '', size = 0;
  for(const [index,line] of text.split(/\r\n|\r|\n/).entries()) {
    const heading = /^\s*\[([^\]]+)\]/.exec(line)?.[1];
    if(heading) section = heading;
    const match = /^\s*([a-z][a-z\d]*)\s*=\s*([^;\r\n]{1,170})(?:;.*)?$/i.exec(line);
    if(!match || !configSections.get(section.toLowerCase())?.has(match[1].toLowerCase()) || secretLine.test(match[2])) continue;
    const raw = match[2].trim();
    if(!/^[\p{L}\p{M}\p{N}_ ./+:'"{}-]+$/u.test(raw)) continue;
    const value = `L${index+1} [${section}] ${match[1]}=${raw}`;
    if(size + value.length + 1 > maxText) break;
    size += value.length + 1;
    selected.push([index+1,value]);
  }
  const lineNumbers = selected.map(([line]) => line);
  return {text:selected.map(([,value]) => value).join('\n'),location:{kind:'lines',startLine:lineNumbers[0],endLine:lineNumbers.at(-1),lineNumbers}};
}

function excerpt(text,terms) {
  const lines = text.split(/\r\n|\r|\n/);
  let start = 0;
  if(terms.length) {
    const match = lines.findIndex(line => terms.some(term => line.toLowerCase().includes(term)) && !secretLine.test(line));
    if(match >= 0) start = Math.max(0,match-2);
  }
  const output = [];
  let size = 0, end = start;
  let privateKey = false;
  for(let index=0; index<start; index++) {
    if(privateKeyStart.test(lines[index])) privateKey = true;
    if(privateKeyEnd.test(lines[index])) privateKey = false;
  }
  for(const line of lines.slice(start,start+36)) {
    if(privateKeyStart.test(line)) privateKey = true;
    const safe = privateKey || secretLine.test(line) ? '[redacted]' : line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'');
    if(privateKeyEnd.test(line)) privateKey = false;
    const shortened = safe.length > 350 ? `${safe.slice(0,347)}...` : safe;
    if(size + shortened.length + 1 > maxText) break;
    size += shortened.length + 1;
    output.push(shortened);
    end++;
  }
  while(output.length && !output.at(-1).trim()) { output.pop(); end--; }
  return {text:output.join('\n').trimEnd(),location:{kind:'lines',startLine:start+1,endLine:end}};
}

async function fileEvidence({project,relative,descriptor,kind,terms,fs,signal}) {
  const bytes = await checkedFile(project,relative,fs,signal);
  const version = {sha256:sha256(bytes)};
  if(relative === descriptor && project.descriptorHash && project.descriptorHash !== version.sha256)
    fail('WIKI_SOURCE_CHANGED','UE 工程描述文件已变化，请重新收集知识来源。');
  let text;
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try { text = new TextDecoder(encoding,{fatal:true}).decode(bytes); }
  catch { fail('WIKI_SOURCE_INVALID',`文本来源不是有效的 UTF-8 或带 BOM 的 UTF-16：${relative}`); }
  if(text.includes('\0')) fail('WIKI_SOURCE_INVALID',`Wiki 不读取二进制来源：${relative}`);
  const contents = kind === 'descriptor' ? descriptorText(text) : kind === 'config' ? configText(text) : excerpt(text,terms);
  return contents.text ? {kind,path:relative,...contents,version} : null;
}

function relevance(value,terms) {
  const lower = value.toLowerCase();
  return terms.reduce((score,term) => score+(lower.includes(term) ? 20 : 0),0);
}

async function discover(project,descriptor,topics,terms,signal) {
  const roots = ['Config','ProjectKnowledge','Plugins','Docs'];
  if(process.platform !== 'win32') roots.push('docs');
  if(topics.has('cpp') || topics.has('overview') || terms.length) roots.push('Source','Script','Shaders');
  const queue = roots.map(name => [name,0]);
  const candidates = [];
  let scanned = 0, directories = 0, truncated = false;
  const add = (relative,kind) => {
    let weight = relevance(relative,terms);
    if(kind === 'config') weight += /DefaultEngine\.ini$/i.test(relative) ? 18 : 5;
    if(kind === 'document') weight += /(project_purpose|architecture_rules|readme)/i.test(relative) ? 14 : 9;
    if(kind === 'source') weight += /(?:\.Build\.cs|\.Target\.cs|Subsystem|GameMode|GameInstance)/i.test(relative) ? 11 : 3;
    if(kind === 'descriptor') weight += 8;
    candidates.push({relative,kind,weight});
  };
  add('README.md','document');
  while(queue.length) {
    signal?.throwIfAborted();
    const [relative,depth] = queue.shift();
    if(depth > 8) { truncated = true; continue; }
    if(directories++ >= maxScanDirs || scanned >= maxScanEntries) { truncated = true; break; }
    const folder = path.join(project.projectRoot,relative);
    try {
      if(!samePath(await realpath(folder),folder)) continue;
      const entries = [];
      const handle = await opendir(folder);
      for await(const entry of handle) {
        if(scanned++ >= maxScanEntries) { truncated = true; break; }
        if(!excludedSegment(entry.name)) entries.push(entry);
      }
      entries.sort((a,b) => order(a.name,b.name));
      for(const entry of entries) {
        const name = `${relative}/${entry.name}`;
        if(entry.isDirectory()) {
          if((relative === 'Plugins' && entry.name.toLowerCase() === 'dshunrealbridge') || /\/Content(?:\/|$)/i.test(name)) continue;
          queue.push([name,depth+1]);
        } else if(entry.isFile()) {
          const kind = pathKind(name,descriptor);
          if(kind && !/[\x00-\x1f:\u007f<>|?*\\]/.test(name)) add(name,kind);
        }
      }
    } catch(error) { if(!fileAccessErrors.has(error.code)) throw error; }
  }
  return {candidates:candidates.sort((a,b) => b.weight-a.weight || order(a.relative,b.relative)),truncated};
}

const isBlueprint = entry => /Blueprint|AnimBlueprint/i.test(entry.assetClass ?? '') || /(?:^|\/)(?:BP|WBP|ABP)_/i.test(entry.assetPath);
const isLevel = entry => /(?:^|\.)World$/.test(entry.assetClass ?? '');

const list = (items,count) => Array.isArray(items) ? items.slice(0,count) : [];

function linkText(edge) {
  const endpoint = pin => {
    const node = shortString(pin?.nodeTitle ?? pin?.nodeGuid,46), name = shortString(pin?.pinName,24);
    return node && (name ? `${node}.${name}` : node);
  };
  const from = endpoint(edge?.from), to = endpoint(edge?.to);
  return from && to ? `${from} -> ${to}` : undefined;
}

function assetDetails(entry,snapshot,terms) {
  const blueprint = snapshot.blueprint;
  const graphs = ['eventGraphs','functions','macros','otherGraphs'].flatMap(key => list(blueprint?.[key],24));
  const graphScore = graph => relevance(String(graph?.name ?? ''),terms)+(graph?.graphKind === 'EventGraph' ? 2 : 0)+Number(!!graph?.nodes?.length);
  const graph = graphs.reduce((best,candidate) => !best || graphScore(candidate)>graphScore(best) ? candidate : best,null);
  const graphName = shortString(graph?.name,72);
  const graphNames = graphs.slice(0,12).map(item => shortString(item?.name,72)).filter(Boolean);
  const nodes = list(graph?.nodes,6).map(node => {
    const label = shortString(node?.title ?? node?.nodeClass,65), id = shortString(node?.nodeGuid,36);
    return label && (id ? `${label} [${id}]` : label);
  }).filter(Boolean);
  const attachments = (edges,count) => list(edges,count).map(linkText).filter(Boolean);
  const names = rows => list(rows,6).map(row => shortString(row?.name,64)).filter(Boolean);
  const level = isLevel(entry);
  const dependencies = entry.dependencies.filter(value => !/^\/(?:Engine|Script)\//i.test(value)).slice(0,6).map(value => shortString(value,120)).filter(Boolean);
  const text = structuredText({assetClass:shortString(entry.assetClass,120),package:shortString(entry.packageName,120),
    coverage:shortString(entry.coverage?.status,60),...(level ? {staticProjectPackageDependencies:dependencies} : {}),
    parentClass:shortString(blueprint?.parentClass,120),sampledGraph:graphName,graphPath:shortString(graph?.path,160),
    staticExecutionLinks:attachments(graph?.executionLines,4),staticDataLinks:attachments(graph?.dataLines,2),
    nodes,graphs:graphNames,components:names(blueprint?.components),variables:names(blueprint?.variables),
    materialExpressions:names(snapshot.material?.expressions),materialParameterNames:names(snapshot.materialInstance?.parameters),
    ...(!level ? {staticProjectPackageDependencies:dependencies} : {})});
  const section = blueprint ? 'blueprint' : level ? 'package' : snapshot.material ? 'material' : snapshot.materialInstance ? 'materialInstance' : undefined;
  return {text, ...(section ? {section} : {}), ...(graphName ? {graph:graphName} : {})};
}

export function versionForAsset(current,entry) {
  return {generation:current.generation,manifestSha1:current.manifestSha1,snapshotSha1:entry.sha1};
}

function assetProblem(error) {
  if(error.code === 'KNOWLEDGE_TIMEOUT') return 'snapshot_timeout';
  return error.code === 'SNAPSHOT_STALE' ? 'snapshot_stale' : 'snapshot_unavailable';
}

export async function collectWikiAssets({project,snapshot,requested,topics,terms,signal}) {
  const result = {evidence:[],warnings:[],snapshot:{available:false,reason:'snapshot_missing'}};
  const warn = message => { if(result.warnings.length < 12) result.warnings.push(message.slice(0,260)); };
  const selected = new Set(topics);
  let store;
  try {
    store = await openSnapshot(project,snapshot);
  } catch(error) {
    signal?.throwIfAborted();
    if(!fileAccessErrors.has(error.code) && !error.code?.startsWith('SNAPSHOT_') && !(error instanceof SyntaxError)) throw error;
    const reason = assetProblem(error);
    result.snapshot = {available:false,reason};
    warn(`UE 资产快照不可用（${reason}），本次仍可使用文本来源。`);
    return result;
  }
  if(!store) {
    warn('当前工程没有已导入的 UE 资产快照。');
    return result;
  }
  result.snapshot = {available:true,generation:snapshot.generation,assetCount:store.entries.size,
    excludedCount:store.manifest.excluded.length,complete:store.manifest.complete,capturedAt:store.manifest.capturedAt,liveState:'not_verified'};
  const seen = new Set();
  const collect = async entry => {
    signal?.throwIfAborted();
    if(entry.assetPath.length > 512 || !ueAssetPath.test(entry.assetPath) || seen.has(entry.assetPath)) return;
    seen.add(entry.assetPath);
    try {
      const asset = await store.read(entry);
      const details = assetDetails(entry,asset,terms);
      if(details.text) result.evidence.push({kind:'asset',path:entry.assetPath,...details,version:versionForAsset(snapshot,entry)});
    } catch(error) {
      signal?.throwIfAborted();
      if(!fileAccessErrors.has(error.code) && !error.code?.startsWith('SNAPSHOT_') && !(error instanceof SyntaxError)) throw error;
      const state = error.code === 'SNAPSHOT_STALE' ? await store.verify(entry) : assetProblem(error);
      warn(`未纳入资产 ${entry.assetPath}（${state}）。`);
    }
  };
  for(const assetPath of requested) {
    const entry = store.find(assetPath);
    if(entry) await collect(entry);
    else {
      const excluded = store.manifest.excluded.find(item => item?.assetPath === assetPath || item?.assetPath?.split?.('.')[0] === assetPath || item?.packageName === assetPath);
      const reason = excluded?.reason === 'unsaved_or_dirty_package' ? '资产未保存或有未保存改动' : excluded ? '该资产被排除在快照外' : '该代快照未覆盖此资产';
      warn(`未纳入资产 ${assetPath}（${reason}）。`);
    }
  }
  if(requested.length) return result;
  const ranked = [];
  const compare = (a,b) => b.score-a.score || order(a.entry.assetPath,b.entry.assetPath);
  let level, blueprint;
  for(const entry of store.entries.values()) {
    const levelEntry = isLevel(entry), blueprintEntry = isBlueprint(entry);
    const score = relevance(entry.assetPath,terms);
    if(!levelEntry && !blueprintEntry && !selected.has('assets') && !score) continue;
    const candidate = {entry,score:score+(blueprintEntry && selected.has('blueprints') ? 10 : 0)+(levelEntry && selected.has('levels') ? 10 : 0)};
    if(levelEntry && (!level || compare(candidate,level)<0)) level = candidate;
    if(blueprintEntry && (!blueprint || compare(candidate,blueprint)<0)) blueprint = candidate;
    if(ranked.length < 4 || compare(candidate,ranked.at(-1)) < 0) {
      ranked.push(candidate);
      ranked.sort(compare);
      if(ranked.length > 4) ranked.pop();
    }
  }
  const representatives = [selected.has('levels') && level,selected.has('blueprints') && blueprint,...ranked].filter(Boolean);
  for(const {entry} of representatives) await collect(entry);
  return result;
}

function changedEvidence(item) {
  fail('WIKI_SOURCE_CHANGED',`引用来源已变化或无法验证，请重新生成 Wiki 草稿：${item.path}`);
}

export async function verifyWikiAssets({project,snapshot,evidence,signal}) {
  let store;
  for(const item of evidence) {
    signal?.throwIfAborted();
    try {
      if(!store) store = await openSnapshot(project,snapshot);
      if(!store || snapshot.generation !== item.version.generation || snapshot.manifestSha1 !== item.version.manifestSha1) changedEvidence(item);
      const entry = store.find(item.path);
      if(!entry || entry.sha1 !== item.version.snapshotSha1) changedEvidence(item);
      await store.read(entry);
    } catch(error) {
      signal?.throwIfAborted();
      if(error.code === 'WIKI_SOURCE_CHANGED') throw error;
      if(!sourceErrors.has(error.code) && !error.code?.startsWith('SNAPSHOT_') && !(error instanceof SyntaxError)) throw error;
      changedEvidence(item);
    }
  }
  return {verified:true};
}

export async function collectWikiEvidence({project,snapshots,input,fs,signal,verify,runAssetTask,limitToolResponse=true}) {
  signal?.throwIfAborted();
  await verify?.();
  const descriptor = projectRelative(project.projectRoot,project.projectFile);
  const topics = new Set(input.topics);
  const terms = [...new Set((input.focus ?? '').slice(0,250).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [])].slice(0,12);
  const files = [...new Set((input.sourcePaths ?? []).map(raw => normalizeFilePath(raw,descriptor)))];
  const assets = [...new Set(input.assetPaths ?? [])];
  if(files.length > maxFiles || assets.length > maxAssets) fail('WIKI_SOURCE_INVALID','Wiki 来源文件或资产数量超过单次限制。');
  if(assets.some(raw => typeof raw !== 'string' || raw.length > 512 || !ueAssetPath.test(raw))) fail('WIKI_SOURCE_INVALID','资产来源必须是完整的 UE 项目资产或包路径。');

  const evidence = [], warnings = [], coverage = {files:0,assets:0,discoveryTruncated:false,budgetTruncated:false};
  let size = 0;
  const add = item => {
    const row = {id:`e${evidence.length+1}`,...item};
    if(limitToolResponse) {
      const length = JSON.stringify(row).length;
      if(size + length > maxBundle) { coverage.budgetTruncated = true; return false; }
      size += length;
    }
    evidence.push(row);
    coverage[item.kind === 'asset' ? 'assets' : 'files']++;
    return true;
  };
  const warn = message => { if(warnings.length < 12) warnings.push(message.slice(0,260)); };
  const readAssets = async() => {
    if(!assets.length && !['overview','blueprints','levels','assets'].some(topic => topics.has(topic))) return;
    signal?.throwIfAborted();
    await verify?.();
    try {
      const snapshot = await snapshots?.current(project);
      const args = {snapshot,requested:assets,topics:[...topics],terms};
      const data = snapshot && runAssetTask ? await runAssetTask('wiki_asset_collect_internal',args) : await collectWikiAssets({project,signal,...args});
      coverage.snapshot = data.snapshot;
      for(const item of data.evidence) add(item);
      for(const warning of data.warnings) warn(warning);
    } catch(error) {
      signal?.throwIfAborted();
      if(!fileAccessErrors.has(error.code) && !unavailableAssetErrors.has(error.code) && !error.code?.startsWith('SNAPSHOT_') && !(error instanceof SyntaxError)) throw error;
      const reason = assetProblem(error);
      coverage.snapshot = {available:false,reason};
      warn(`UE 资产快照不可用（${reason}），本次仍可使用文本来源。`);
    }
    await verify?.();
  };
  const visited = new Set();
  const read = async(relative,kind,explicit=false) => {
    const identity = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if(visited.has(identity)) return;
    visited.add(identity);
    signal?.throwIfAborted();
    await verify?.();
    try {
      const item = await fileEvidence({project,relative,descriptor,kind,terms,fs,signal});
      if(item) add(item);
      else if(explicit) warn(`文本来源没有可用内容：${relative}。`);
    } catch(error) {
      signal?.throwIfAborted();
      if(!sourceErrors.has(error.code)) throw error;
      if(explicit || relative === descriptor) {
        if(fileAccessErrors.has(error.code)) fail('WIKI_SOURCE_INVALID',`无法访问选定的项目来源：${relative}`);
        throw error;
      }
    }
  };
  await read(descriptor,'descriptor',true);
  for(const relative of files) await read(relative,pathKind(relative,descriptor),true);
  if(assets.length) await readAssets();
  const {candidates,truncated} = await discover(project,descriptor,topics,terms,signal);
  coverage.discoveryTruncated = truncated;
  const observed = {};
  let automaticReads = 0;
  for(const {relative,kind} of candidates) {
    // Reserve source classes a slot even when many higher-ranked files exist.
    if(coverage.files >= Math.max(files.length+1,9) || coverage.budgetTruncated) break;
    if((observed[kind] ?? 0) >= (kind === 'config' || kind === 'descriptor' ? 2 : 4)) continue;
    if(automaticReads++ >= maxAutomaticReads) { coverage.discoveryTruncated = true; break; }
    const previous = coverage.files;
    await read(relative,kind);
    if(coverage.files > previous) observed[kind] = (observed[kind] ?? 0) + 1;
  }
  if(!assets.length) await readAssets();
  if(coverage.budgetTruncated) warn('达到单次证据体量上限，可缩小范围后分批生成。');
  if(coverage.discoveryTruncated) warn('工程较大，默认发现范围已截断，可指定关键路径。');
  signal?.throwIfAborted();
  await verify?.();
  return {evidence,warnings,coverage};
}

export async function verifyWikiEvidence({project,snapshots,evidence,fs,signal,verify,runAssetTask}) {
  const assets = [];
  for(const item of evidence) {
    signal?.throwIfAborted();
    await verify?.();
    if(item.kind === 'asset') { assets.push(item); continue; }
    try {
      const relative = normalizeFilePath(item.path,projectRelative(project.projectRoot,project.projectFile));
      const bytes = await checkedFile(project,relative,fs,signal);
      if(item.version.sha256 !== sha256(bytes)) changedEvidence(item);
    } catch(error) {
      signal?.throwIfAborted();
      if(error.code === 'WIKI_SOURCE_CHANGED') throw error;
      if(!sourceErrors.has(error.code)) throw error;
      changedEvidence(item);
    }
  }
  if(assets.length) {
    try {
      const snapshot = await snapshots?.current(project);
      if(!snapshot) changedEvidence(assets[0]);
      const args = {snapshot,evidence:assets.map(({path,version}) => ({path,version}))};
      const data = runAssetTask ? await runAssetTask('wiki_asset_verify_internal',args) : await verifyWikiAssets({project,signal,...args});
      const latest = await snapshots.current(project);
      if(data?.verified !== true || latest?.generation !== snapshot.generation || latest.manifestSha1 !== snapshot.manifestSha1) changedEvidence(assets[0]);
    } catch(error) {
      signal?.throwIfAborted();
      if(error.code === 'WIKI_SOURCE_CHANGED') throw error;
      if(!sourceErrors.has(error.code) && !error.code?.startsWith('SNAPSHOT_') && !(error instanceof SyntaxError)) throw error;
      changedEvidence(assets[0]);
    }
  }
  signal?.throwIfAborted();
  await verify?.();
}

// Shared by the architecture collector; never send raw project text to the model.
export function sanitizeWikiText(text) {
  let privateKey=false;
  return text.split(/\r\n|\r|\n/).map(line=>{
    if(privateKeyStart.test(line)) privateKey=true;
    const safe=privateKey||secretLine.test(line)?'[redacted]':line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'');
    if(privateKeyEnd.test(line)) privateKey=false;
    return safe;
  }).join('\n');
}
