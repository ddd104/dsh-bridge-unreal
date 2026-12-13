import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import path from 'node:path';
import {projectCacheRoot,checkCachePath} from './project-cache.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Content-addressed, per-project records survive process restarts. A record is
// committed independently so a cancelled run keeps every successful response.
export class WikiGenerationCache {
  constructor(project,{writable=true}={}) {
    this.root=path.join(projectCacheRoot(project),'WikiGeneration','v1');
    this.projectId=project.projectId;this.writable=writable;
  }
  file(key) {
    if(!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Wiki cache key');
    return path.join(this.root,`${key}.json`);
  }
  async get(key) {
    const file=this.file(key);await checkCachePath(file);
    try {
      const record=JSON.parse(await readFile(file,'utf8'));
      if(!record||typeof record.value!=='object'||!record.value) return undefined;
      return record.projectId===this.projectId&&record.key===key&&record.sha256===digest(record.value)?record.value:undefined;
    } catch(error) {
      if(error.code==='ENOENT'||error instanceof SyntaxError) return undefined;
      throw error;
    }
  }
  async set(key,value) {
    if(!this.writable) return;
    const file=this.file(key);await checkCachePath(file);await mkdir(this.root,{recursive:true});
    const temporary=path.join(this.root,`.${key}-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary,JSON.stringify({projectId:this.projectId,key,value,sha256:digest(value)}),{flag:'wx'});
      await checkCachePath(file);await rename(temporary,file);
    } finally {await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  }
}
