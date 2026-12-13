import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const windows = {skip: process.platform !== 'win32' && 'Windows source installer'};
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
async function put(file, text) {
  await mkdir(dirname(file), {recursive: true});
  await writeFile(file, text);
}
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ue-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const game = join(home, '临时 Game');
  const project = join(game, 'SyncFixture.uproject');
  const target = join(game, 'Plugins/DSHUnrealBridge');
  const legacy = join(game, 'Plugins/AgentProjectGraph');
  const backups = join(game, 'Saved/DSHUnrealBridgeBackups');
  const work = join(game, 'Saved/DSHUnrealBridgeInstaller');
  const calls = join(home, 'calls.log');
  const cli = join(home, 'dsh.cmd');
  const archive = join(home, 'fixture.tgz');
  await put(project, JSON.stringify({FileVersion: 3, EngineAssociation: '5.8'}));
  await put(join(home, 'profiles/fixture/package.json'), '{}');
  await put(cli, '@echo off\r\necho %*>>"%DSH_HOME%\\calls.log"\r\nexit /b %CLI_STATUS%\r\n');
  await put(archive, 'fake CLI archive');
  function run(action, {failCli = false, expectError = false, dshOnly = false} = {}) {
    const result = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, action + '.ps1'),
      '-Profile', 'fixture', '-DshCli', cli, ...(dshOnly ? [] : ['-Project', project]),
      ...(action === 'install' ? ['-Archive', archive] : []),
    ], {
      cwd: home, windowsHide: true, encoding: 'utf8',
      env: {...process.env, DSH_HOME: home, CLI_STATUS: failCli ? '1' : '0'},
    });
    if (result.error) throw result.error;
    assert.equal(result.status, expectError ? 1 : 0, result.stdout + result.stderr);
    return result.stderr;
  }
  return {target, legacy, backups, work, calls, run};
}

test('source installer preserves project data, archives the legacy plugin and supports removal', windows, async t => {
  const {target, legacy, backups, work, calls, run} = await fixture(t);
  const config = 'Config/Knowledge/ProjectMemory.project.json';
  await put(join(target, 'DSHUnrealBridge.uplugin'), '{"FileVersion":3}');
  await put(join(target, config), '{"custom":true}');
  await put(join(target, 'Cache/UE/current.txt'), 'current');
  await put(join(target, 'Binaries/obsolete.dll'), 'old');
  await put(join(legacy, 'AgentProjectGraph.uplugin'), '{}');
  await put(join(legacy, 'Cache/UE/current.txt'), 'legacy');
  await put(join(legacy, 'Cache/Evidence/old.txt'), 'evidence');
  run('install');
  assert.equal(await readFile(join(target, config), 'utf8'), '{"custom":true}');
  assert.equal(await readFile(join(target, 'Cache/UE/current.txt'), 'utf8'), 'current');
  assert.equal(await readFile(join(target, 'Cache/Evidence/old.txt'), 'utf8'), 'evidence');
  assert.ok(existsSync(join(target, 'Runtime/Win64/node.exe')));
  assert.ok(!existsSync(legacy) && !existsSync(join(target, 'Binaries')));
  const [backup] = await readdir(backups);
  assert.ok(existsSync(join(backups, backup, 'DSHUnrealBridge/Binaries/obsolete.dll')));
  assert.ok(existsSync(join(backups, backup, 'AgentProjectGraph/AgentProjectGraph.uplugin')));
  run('uninstall', {failCli: true, expectError: true});
  assert.ok(existsSync(target));
  run('uninstall');
  assert.ok(!existsSync(target));
  assert.equal((await readdir(backups)).length, 2);
  assert.deepEqual(await readdir(work), []);
  assert.match(await readFile(calls, 'utf8'), /plugin --profile fixture add .*--ignore-scripts[\s\S]*remove dsh-unreal-bridge/);
});

test('source installer checks the UE target and lock before changing DSH', windows, async t => {
  const {target, work, calls, run} = await fixture(t);
  await put(join(target, 'keep.txt'), 'unrelated');
  assert.match(run('install', {expectError: true}), /Unrelated plugin folder/);
  await put(join(target, 'DSHUnrealBridge.uplugin'), '{}');
  await put(join(work, 'install.lock'), 'owned by another installer');
  run('install', {expectError: true});
  assert.ok(!existsSync(calls));
  run('install', {dshOnly: true});
  assert.match(await readFile(calls, 'utf8'), /plugin --profile fixture add /);
  assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'unrelated');
  assert.equal(await readFile(join(work, 'install.lock'), 'utf8'), 'owned by another installer');
});
