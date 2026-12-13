import yauzl from 'yauzl';
import {createWriteStream} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {pipeline} from 'node:stream/promises';

const roots=new Set(['Source','Config','Skills','ThirdParty','Tools','Runtime','DSHUnrealBridge.uplugin','LICENSE','THIRD_PARTY_NOTICES.md']);
const excluded=/^(?:Binaries|Intermediate|Cache|Saved|DerivedDataCache|node_modules|\.git|\.vs|test|tests)$/i;

/** The destination is a fresh, installer-owned staging directory. Never extract over a project. */
export async function extractUeArchive(archive,destination,{signal,maxBytes=256*1024*1024,maxFiles=5000,onProgress=()=>{}}={}) {
  const zip=await new Promise((resolve,reject)=>yauzl.open(archive,{lazyEntries:true,autoClose:true,strictFileNames:true,validateEntrySizes:true},(error,value)=>error?reject(error):resolve(value)));
  return new Promise((resolve,reject)=>{
    let count=0,bytes=0,settled=false,processing=false;
    const seen=new Set();
    const finish=error=>{
      if(settled)return;settled=true;signal?.removeEventListener('abort',abort);zip.close();
      if(error)reject(error);else resolve({fileCount:count,unpackedSize:bytes});
    };
    const abort=()=>{if(!processing)finish(signal.reason??new Error('已取消。'));};
    signal?.addEventListener('abort',abort,{once:true});
    zip.on('error',finish);zip.on('end',()=>finish());
    zip.on('entry',entry=>{void (async()=>{
      processing=true;
      signal?.throwIfAborted();
      const parts=entry.fileName.replace(/\/$/,'').split('/');
      if(parts.shift()!=='DSHUnrealBridge'||parts.some(part=>!part||part==='.'||part==='..'||/[<>:"\\|?*\x00-\x1f]/.test(part)||/[. ]$/.test(part)||/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))throw new Error('压缩包包含无效路径。');
      if(parts.length===0){processing=false;zip.readEntry();return;}
      if(!roots.has(parts[0])||parts.some(part=>excluded.test(part))||/\.(pdb|map|log)$/i.test(entry.fileName))throw new Error(`压缩包包含非发布文件：${entry.fileName}`);
      const mode=(entry.externalFileAttributes>>>16)&0xf000;
      if(mode!==0&&mode!==0x8000&&mode!==0x4000)throw new Error('压缩包包含链接或特殊文件。');
      if(entry.generalPurposeBitFlag&1)throw new Error('不支持加密压缩包。');
      const key=parts.join('/').toLowerCase();
      if(seen.has(key))throw new Error('压缩包包含重复路径。');seen.add(key);
      const path=join(destination,...parts);
      if(entry.fileName.endsWith('/')){await mkdir(path,{recursive:true});processing=false;signal?.throwIfAborted();zip.readEntry();return;}
      count++;bytes+=entry.uncompressedSize;
      if(count>maxFiles||bytes>maxBytes)throw new Error('压缩包超出文件数量或解压体积限制。');
      await mkdir(dirname(path),{recursive:true});
      const stream=await new Promise((resolve,reject)=>zip.openReadStream(entry,(error,value)=>error?reject(error):resolve(value)));
      await pipeline(stream,createWriteStream(path,{flags:'wx'}),{signal});
      onProgress({fileCount:count,unpackedSize:bytes});
      processing=false;signal?.throwIfAborted();
      if(!settled)zip.readEntry();
    })().catch(finish);});
    if(signal?.aborted)abort();else zip.readEntry();
  });
}
