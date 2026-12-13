import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {fetchReleaseArchive,publicReleaseRequest} from '../src/github-release-download.mjs';
import pinned from '../src/ue-release.json' with {type:'json'};
const release={url:'https://github.com/example/private-plugin/releases/download/ue-v0.5.5/plugin.zip',fileName:'plugin.zip',size:3,sha256:'a'.repeat(64)};

test('DSH pins the public UE source release from this repository, including its plugin version',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  const descriptor=JSON.parse(await readFile(new URL('../unreal/DSHUnrealBridge/DSHUnrealBridge.uplugin',import.meta.url),'utf8'));
  const repo=manifest.repository.url.replace(/^git\+/,'').replace(/\.git$/,'');
  assert.equal(pinned.visibility,'public');
  assert.equal(pinned.version,descriptor.VersionName);
  assert.equal(pinned.fileName,`DSHUnrealBridge-${pinned.version}-Win64-source.zip`);
  assert.equal(pinned.url,`${repo}/releases/download/ue-v${pinned.version}/${pinned.fileName}`);
});

test('a missing or blocked public asset never invokes Git credential helpers',async()=>{
  for(const status of [401,403,404]){
    const response=await fetchReleaseArchive(pinned,{
      fetchImpl:async(url,{headers})=>{assert.equal(url,pinned.url);assert.equal(headers.Authorization,undefined);return new Response(null,{status});},
      getCredential:async()=>assert.fail('unexpected credential lookup'),
    });
    assert.equal(response.status,status);
  }
});

test('Windows proxy resolution uses approved origins only and keeps CDN signatures out of the lookup',async()=>{
  const origins=[],agents=[],cdn='https://release-assets.githubusercontent.com/file?signature=example';
  const {signal}=new AbortController();
  const fetchImpl=(url,options)=>publicReleaseRequest(url,options,{
    resolveProxy:async origin=>{origins.push(origin);return 'http://localhost:3128';},
    request:(target,config,done)=>{
      assert.equal(config.signal,signal);
      assert.equal(config.headers.Authorization,undefined);
      agents.push(config.agent);
      const res=Readable.from([Buffer.from('zip')],{objectMode:false});
      if(target===pinned.url)Object.assign(res,{statusCode:302,headers:{location:cdn}});
      else{
        assert.equal(target,cdn);
        Object.assign(res,{statusCode:200,headers:{'content-length':'3'}});
      }
      done(res);return res;
    },
  });
  const response=await fetchReleaseArchive(pinned,{signal,fetchImpl});
  assert.deepEqual(origins,['https://github.com','https://release-assets.githubusercontent.com']);
  assert.notEqual(agents[0],agents[1]);
  assert.equal(response.headers.get('content-length'),'3');
  assert.equal(await response.text(),'zip');
});

test('cancelling during proxy lookup prevents the download from starting',async()=>{
  const controller=new AbortController();
  await assert.rejects(publicReleaseRequest(pinned.url,{signal:controller.signal},{
    resolveProxy:async()=>{controller.abort();return 'http://localhost:3128';},
    request:()=>assert.fail('a cancelled download must not start'),
  }),{name:'AbortError'});
});

test('public releases never read GitHub credentials',async()=>{
  const response=await fetchReleaseArchive(release,{fetchImpl:async()=>new Response('zip'),getCredential:async()=>{throw new Error('must not request a credential');}});
  assert.equal(await response.text(),'zip');
});
test('private release authentication is sent only to the GitHub API, never its CDN',async()=>{
  const calls=[];
  const response=await fetchReleaseArchive(release,{getCredential:async()=> 'test-token',fetchImpl:async(url,options)=>{
    calls.push({url,headers:options.headers});
    if(url===release.url)return new Response(null,{status:404});
    if(url.includes('/releases/tags/'))return Response.json({assets:[{id:123,name:'plugin.zip',size:3,digest:`sha256:${release.sha256}`}]});
    if(url.includes('/releases/assets/'))return new Response(null,{status:302,headers:{location:'https://release-assets.githubusercontent.com/asset?signature=example'}});
    return new Response('zip');
  }});
  assert.equal(await response.text(),'zip');assert.equal(calls.length,4);
  for(const call of calls)assert.equal(call.headers.Authorization,call.url.startsWith('https://api.github.com/')?'Bearer test-token':undefined);
});
test('missing private repo access produces an actionable error without returning a credential',async()=>{
  await assert.rejects(fetchReleaseArchive(release,{fetchImpl:async()=>new Response(null,{status:404}),getCredential:async()=>null}),/Git Credential Manager/);
  await assert.rejects(fetchReleaseArchive(release,{fetchImpl:async()=>new Response(null,{status:404}),getCredential:async()=> 'test-token'}),error=>/HTTP 404/.test(error.message)&&!error.message.includes('test-token'));
});
