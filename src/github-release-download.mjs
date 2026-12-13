import {execFile} from 'node:child_process';
import {Agent,get} from 'node:https';
import {Readable} from 'node:stream';
import {promisify} from 'node:util';

const run=promisify(execFile);

// Resolve each approved origin separately so Windows can apply its bypass list.
// Signed CDN paths and query parameters never enter the PowerShell command.
async function systemProxy(origin,signal){
  const script=`$u=[uri]$env:DSH_DOWNLOAD_ORIGIN; $p=[Net.WebRequest]::GetSystemWebProxy().GetProxy($u); if ($p -and $p -ne $u) { $p.GetLeftPart([UriPartial]::Authority) }`;
  try{
    const {stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
      windowsHide:true,timeout:5000,signal,env:{...process.env,DSH_DOWNLOAD_ORIGIN:origin},
    });
    if(!stdout.trim())return null;
    const proxy=new URL(stdout.trim());
    if(['http:','https:'].includes(proxy.protocol)&&!proxy.username&&!proxy.password)return proxy.origin;
  }catch{signal?.throwIfAborted();}
  return null;
}

// Use an isolated agent for this download. Leave the DSH process and other plugins alone.
export async function publicReleaseRequest(url,options,{resolveProxy=systemProxy,request=get}={}){
  const proxy=await resolveProxy(new URL(url).origin,options.signal);
  options.signal?.throwIfAborted();
  if(!proxy)return fetch(url,options);
  const agent=new Agent({keepAlive:false,proxyEnv:{HTTPS_PROXY:proxy}});
  const res=await new Promise((resolve,reject)=>{
    request(url,{agent,headers:options.headers,signal:options.signal},resolve).once('error',reject);
  });
  // Redirects are checked by follow() before a new request is made.
  if(res.statusCode!==200)res.destroy();
  const headers=new Headers();
  for(const key of ['location','content-length'])if(res.headers[key])headers.set(key,res.headers[key]);
  return new Response(res.statusCode===200?Readable.toWeb(res):null,{status:res.statusCode,headers});
}

/** Git's credential helper is the existing GitHub login. Never return it over an RPC. */
export async function githubCredential(){
  if(process.env.GITHUB_TOKEN)return process.env.GITHUB_TOKEN;
  return new Promise(resolve=>{
    const child=execFile('git',['credential','fill'],{windowsHide:true,timeout:15000,maxBuffer:1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}},(error,stdout)=>resolve(error?null:/^password=(.+)$/m.exec(stdout)?.[1].trim()??null));
    child.stdin?.on('error',()=>{});child.stdin?.end('protocol=https\nhost=github.com\n\n');
  });
}

const allowedHosts=new Set(['github.com','api.github.com','release-assets.githubusercontent.com','objects.githubusercontent.com']);
async function follow(fetchImpl,url,signal,token){
  for(let redirects=0;redirects<=5;redirects++){
    const parsed=new URL(url);
    if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.port||!allowedHosts.has(parsed.hostname))throw new Error('发布包下载地址不受支持。');
    // Signed CDN redirects carry their own authorization. Never forward the GitHub token to them.
    const headers={Accept:'application/octet-stream',...(token&&parsed.hostname==='api.github.com'?{Authorization:`Bearer ${token}`}:{})};
    const response=await fetchImpl(url,{signal,redirect:'manual',headers});
    if(![301,302,303,307,308].includes(response.status))return response;
    const location=response.headers.get('location');await response.body?.cancel();
    if(!location||redirects===5)throw new Error('下载重定向无效。');
    url=new URL(location,url).href;
  }
}

export async function fetchReleaseArchive(release,{fetchImpl=globalThis.fetch,signal,getCredential=githubCredential}={}){
  const useSystemProxy=release.visibility==='public'&&process.platform==='win32'&&fetchImpl===globalThis.fetch
    &&process.env.NODE_USE_ENV_PROXY!=='1'&&!process.execArgv.includes('--use-env-proxy');
  const response=await follow(useSystemProxy?publicReleaseRequest:fetchImpl,release.url,signal);
  // A missing public asset must never prompt for credentials or query a private repository.
  if(release.visibility==='public'||![401,403,404].includes(response.status))return response;
  await response.body?.cancel();signal?.throwIfAborted();
  const token=await getCredential();signal?.throwIfAborted();
  if(!token)throw new Error('无法访问 UE 发布包。此仓库可能为私有仓库，请先通过 Git Credential Manager 登录有访问权限的 GitHub 账号。');
  const url=new URL(release.url),parts=url.pathname.split('/');
  if(url.hostname!=='github.com'||parts.length!==7||parts[3]!=='releases'||parts[4]!=='download'||!parts.slice(1,3).every(part=>/^[\w.-]+$/.test(part)))throw new Error('发布包仓库地址无效。');
  const api=`https://api.github.com/repos/${parts[1]}/${parts[2]}`;
  const metadata=await fetchImpl(`${api}/releases/tags/${parts[5]}`,{signal,redirect:'error',headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`,'X-GitHub-Api-Version':'2022-11-28'}});
  if(!metadata.ok){await metadata.body?.cancel();throw new Error(`无法读取 UE Release（HTTP ${metadata.status}），请确认版本已发布且 GitHub 账号有仓库访问权限。`);}
  const info=await metadata.json(),asset=info.assets?.find(item=>item.name===release.fileName);
  if(!asset||!Number.isSafeInteger(asset.id)||asset.size!==release.size||asset.digest&&asset.digest!==`sha256:${release.sha256}`)throw new Error('GitHub Release 中的安装包缺失或与发布清单不一致。');
  return follow(fetchImpl,`${api}/releases/assets/${asset.id}`,signal,token);
}
