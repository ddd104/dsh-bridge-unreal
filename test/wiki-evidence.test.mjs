import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {collectWikiEvidence,collectWikiAssets,verifyWikiEvidence,verifyWikiAssets} from '../src/wiki-evidence.mjs';

const hash = (algorithm,value) => createHash(algorithm).update(value).digest('hex');

async function fixture(t) {
  const folder = await mkdtemp(path.join(tmpdir(),'DSH Wiki evidence '));
  t.after(() => rm(folder,{recursive:true,force:true}));
  const projectRoot = path.join(folder,'Project'), projectFile = path.join(projectRoot,'Sample.uproject');
  const descriptor = JSON.stringify({FileVersion:3,Modules:[{Name:'Sample',Type:'Runtime'}],Credential:'never disclose me'});
  const write = async(relative,value) => {
    const file = path.join(projectRoot,relative);
    await mkdir(path.dirname(file),{recursive:true});
    await writeFile(file,value);
    return file;
  };
  await write('Sample.uproject',descriptor);
  return {folder,write,project:{projectRoot,projectFile,descriptorHash:hash('sha256',descriptor)}};
}

test('Wiki collection bounds source scope, retains line locations, and rechecks original bytes',async t => {
  const {folder,project,write} = await fixture(t);
  await write('Source/Sample.cpp','// initial\n// OPENAI_API_KEY=sensitive string\nvoid FocusEntry() {}\n// -----BEGIN PRIVATE KEY-----\n// private payload\n// -----END PRIVATE KEY-----\n');
  await write('Config/DefaultEngine.ini','[/Script/EngineSettings.GameMapsSettings]\nGameDefaultMap=/Game/Maps/Main.Main\nCredentials=dont include text\n[Other]\nGameDefaultMap=wrong section\n');
  await write('ProjectKnowledge/GeneratedWiki/cpp-old.md','Never use generated pages as primary evidence.');
  await write('Docs/onboarding.md','# Team process\nVerify the main map.');
  const input = {topics:['overview','cpp','team'],sourcePaths:['Source\\Sample.cpp'],focus:'FocusEntry'};
  const first = await collectWikiEvidence({project,input});
  const again = await collectWikiEvidence({project,input});
  assert.deepEqual(again,first);
  assert.deepEqual(first.evidence[1].location,{kind:'lines',startLine:1,endLine:6});
  assert.match(first.evidence[1].text,/FocusEntry/);
  assert.match(first.evidence.find(item => item.kind === 'config').text,/GameDefaultMap=\/Game\/Maps\/Main.Main/);
  assert.ok(first.evidence.some(item => item.path === 'Docs/onboarding.md'));
  assert.doesNotMatch(JSON.stringify(first.evidence),/never disclose|sensitive string|private payload|dont include|wrong section|primary evidence/i);
  assert.equal(first.coverage.snapshot.available,false);
  await verifyWikiEvidence({project,evidence:first.evidence});
  await write('Source/Sample.cpp','void FocusEntry() { throw 1; }');
  await assert.rejects(verifyWikiEvidence({project,evidence:first.evidence}),{code:'WIKI_SOURCE_CHANGED'});
  const outside = path.join(folder,'External');
  await mkdir(outside);
  await writeFile(path.join(outside,'Hidden.cpp'),'Must stay outside.');
  await symlink(outside,path.join(project.projectRoot,'Source','Link'),'junction');
  for(const relative of ['Source/Link/Hidden.cpp','Source/../Sample.uproject','ProjectKnowledge/GeneratedWiki/cpp-old.md','Source/Missing.cpp']) {
    await assert.rejects(collectWikiEvidence({project,input:{...input,sourcePaths:[relative]}}),{code:'WIKI_SOURCE_INVALID'});
  }
});

test('Wiki asset evidence distinguishes dirty and missing and cites a checked Blueprint graph',async t => {
  const {project,write} = await fixture(t);
  const generation = randomUUID(), cache = `Published/${generation}`, assetPath = '/Game/Blueprints/BP_Sample.BP_Sample';
  const packageName = '/Game/Blueprints/BP_Sample', packageFile = 'Content/Blueprints/BP_Sample.uasset';
  const saved = 'fixture asset bytes';
  await write(packageFile,saved);
  const asset = JSON.stringify({assetPath,projectId:project.projectFile,packageDirty:false,blueprint:{parentClass:'/Script/Engine.Actor',
    eventGraphs:[{name:'EventGraph',graphKind:'EventGraph',executionLines:[{from:{nodeTitle:'Begin Play',pinName:'then'},to:{nodeTitle:'Restore Lamp',pinName:'execute'}}]}]}});
  const file = `assets/${'a'.repeat(32)}.json`;
  await write(`${cache}/${file}`,asset);
  const manifest = JSON.stringify({schemaVersion:1,capability:'ue_snapshot_export_v1',generation,editorId:'editor_1',
    projectFile:project.projectFile,projectId:project.projectFile,descriptorSha1:hash('sha1',JSON.stringify({FileVersion:3,Modules:[{Name:'Sample',Type:'Runtime'}],Credential:'never disclose me'})),
    evidenceKind:'saved_package_snapshot',capturedAt:'2026-11-27T10:00:00.000Z',scanComplete:true,complete:false,
    excluded:[{assetPath:'/Game/Blueprints/BP_Dirty.BP_Dirty',reason:'unsaved_or_dirty_package'}],
    assets:[{assetPath,assetClass:'/Script/Engine.Blueprint',packageName,packageFile,file,sha1:hash('sha1',asset),coverage:{status:'partial'},dependencies:[],
      sourceFiles:[{path:packageFile,exists:true,sha1:hash('sha1',saved)}]}]});
  await write(`${cache}/manifest.json`,manifest);
  const snapshot = {generation,cache:path.join(project.projectRoot,cache),manifestSha1:hash('sha1',manifest)};
  const snapshots = {current:async() => snapshot};
  const operations = [];
  const runAssetTask = async(tool,args) => {
    operations.push(tool);
    const run = tool === 'wiki_asset_collect_internal' ? collectWikiAssets : verifyWikiAssets;
    return run({project,...args});
  };
  const result = await collectWikiEvidence({project,snapshots,runAssetTask,input:{topics:['blueprints'],assetPaths:[packageName,'/Game/Blueprints/BP_Dirty','/Game/Blueprints/BP_Unknown']}});
  const item = result.evidence.find(entry => entry.kind === 'asset');
  assert.equal(item.path,assetPath);
  assert.equal(item.graph,'EventGraph');
  assert.match(item.text,/Begin Play\.then -> Restore Lamp\.execute/);
  assert.match(result.warnings.join('\n'),/未保存.*改动/);
  assert.match(result.warnings.join('\n'),/未覆盖此资产/);
  await verifyWikiEvidence({project,snapshots,runAssetTask,evidence:[item]});
  await write(packageFile,'later edited');
  await assert.rejects(verifyWikiEvidence({project,snapshots,runAssetTask,evidence:[item]}),{code:'WIKI_SOURCE_CHANGED'});
  assert.deepEqual(operations,['wiki_asset_collect_internal','wiki_asset_verify_internal','wiki_asset_verify_internal']);
});
