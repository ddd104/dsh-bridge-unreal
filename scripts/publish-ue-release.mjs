import {readFile,stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),output=join(root,'dist','ue');
const manifest=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
const repo=/^(?:git\+)?https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(manifest.repository?.url)?.[1];
if(!repo)throw new Error('Expected a GitHub repository URL in package.json');
const release=JSON.parse(await readFile(join(output,'ue-release.json'),'utf8'));
const tag=`ue-v${release.version}`;
const fileName=`DSHUnrealBridge-${release.version}-Win64-source.zip`;
if(!/^\d+\.\d+\.\d+$/.test(release.version)||release.fileName!==fileName||release.url!==`https://github.com/${repo}/releases/download/${tag}/${fileName}`)throw new Error('Unexpected release destination');
const files=[release.fileName,`${release.fileName}.sha256`,'ue-release.json'];
const artifacts=[];
for(const name of files){
  const path=join(output,name),size=(await stat(path)).size,sum=createHash('sha256');
  for await(const data of createReadStream(path))sum.update(data);
  artifacts.push({name,path,size,digest:`sha256:${sum.digest('hex')}`});
}
if(artifacts[0].size!==release.size||artifacts[0].digest!==`sha256:${release.sha256}`)throw new Error('ZIP does not match the generated release manifest');
if((await readFile(artifacts[1].path,'utf8')).trim()!==`${release.sha256}  ${release.fileName}`)throw new Error('SHA256 sidecar mismatch');

let token=process.env.GITHUB_TOKEN;
if(!token){
  const credential=spawnSync('git',['credential','fill'],{cwd:root,input:'protocol=https\nhost=github.com\n\n',encoding:'utf8',windowsHide:true,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'},timeout:20000});
  if(credential.status===0)token=/^password=(.+)$/m.exec(credential.stdout)?.[1].trim();
}
if(!token)throw new Error('No GitHub credential available. Set GITHUB_TOKEN or upload dist/ue artifacts manually.');
const headers={Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'DSHUnrealBridge-release'};
async function request(url,options={}){
  const response=await fetch(url,{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(180000)});
  const value=await response.json();
  if(!response.ok)throw new Error(`GitHub ${response.status}: ${value.message??'request failed'}`);
  return value;
}
const api=`https://api.github.com/repos/${repo}`;
const found=await fetch(`${api}/releases/tags/${tag}`,{headers,signal:AbortSignal.timeout(20000)});
let target;
if(found.ok)target=await found.json();
else if(found.status===404){
  const commit=spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'});
  if(commit.status!==0)throw new Error('Cannot identify release source commit');
  target=await request(`${api}/releases`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tag_name:tag,target_commitish:commit.stdout.trim(),name:`DSH Unreal Bridge ${release.version} — Windows source plugin`,draft:true,prerelease:false,body:`UE source plugin for Windows x64 / UE 5.8.\n\nContains C++ source, pinned Node runtime and prepared knowledge tools. Excludes UE Binaries, Intermediate, project Cache and node_modules. Build with the target Unreal Engine and C++ toolchain before use.\n\nDSH 0.6.6 or later can download and install this archive from Settings → Unreal Bridge → UE plugin installation. The host pins the archive version and SHA256.\n\nSHA256: ${release.sha256}`})});
}else throw new Error(`Cannot inspect release: HTTP ${found.status}`);
for(const artifact of artifacts){
  const existing=target.assets.find(asset=>asset.name===artifact.name);
  if(existing){if(existing.digest!==artifact.digest||existing.size!==artifact.size)throw new Error(`Existing release asset differs; refusing to replace ${artifact.name}`);console.log(`Verified existing asset: ${artifact.name}`);continue;}
  const url=new URL(target.upload_url.split('{')[0]);
  if(url.protocol!=='https:'||url.hostname!=='uploads.github.com')throw new Error('Unexpected asset upload host');
  url.searchParams.set('name',artifact.name);
  const uploaded=await request(url.href,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:await readFile(artifact.path)});
  if(uploaded.digest!==artifact.digest||uploaded.size!==artifact.size)throw new Error(`Uploaded asset did not match: ${artifact.name}`);
  console.log(`Uploaded and verified: ${artifact.name}`);
}
if(target.draft)target=await request(`${api}/releases/${target.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({draft:false})});
console.log(`Published UE release: ${target.html_url}`);
