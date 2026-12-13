import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import Renderer,{act} from 'react-test-renderer';
import {UeInstallPanel} from '../src/ue-install-client.mjs';
const h=React.createElement;
const button=(tree,label)=>tree.root.findAllByType('button').find(node=>node.children.includes(label));
const text=tree=>JSON.stringify(tree.toJSON());
const idle={supported:true,cached:false,lastProject:'',release:{version:'0.5.5',size:37363003,testedEngine:'5.8'},job:null};
async function mount(t,access,pickDirectory){let tree;await act(async()=>{tree=Renderer.create(h(UeInstallPanel,{access,pickDirectory}));});t.after(async()=>{await act(async()=>tree.unmount());});return tree;}

test('project selection and installation are explicit and never require or save a conversation',async t=>{
  const calls=[];let state=idle;
  const access={status:async()=>state,inspect:async options=>{calls.push(['inspect',options]);return {planId:'plan',projectName:'Demo',target:'D:/Demo/Plugins/DSHUnrealBridge',engine:'5.8',installedVersion:null,releaseVersion:'0.5.5',warnings:[]};},install:async options=>{calls.push(['install',options]);state={...idle,job:{id:'job',kind:'install',status:'running',phase:'downloading',message:'正在下载',receivedBytes:4,totalBytes:100,cancellable:true}};},cancel:async options=>calls.push(['cancel',options])};
  const tree=await mount(t,access,async()=> 'D:/Demo');assert.equal(button(tree,'检查项目').props.disabled,true);
  await act(async()=>button(tree,'选择目录').props.onClick());assert.equal(tree.root.findByType('input').props.value,'D:/Demo');assert.deepEqual(calls,[]);
  await act(async()=>button(tree,'检查项目').props.onClick());assert.ok(button(tree,'下载并安装到此项目'));
  await act(async()=>tree.root.findByType('input').props.onChange({target:{value:'D:/Other'}}));assert.equal(button(tree,'下载并安装到此项目'),undefined);
  await act(async()=>button(tree,'检查项目').props.onClick());await act(async()=>button(tree,'下载并安装到此项目').props.onClick());
  assert.deepEqual(calls.at(-1),['install',{planId:'plan'}]);assert.equal(tree.root.findByType('input').props.disabled,true);assert.ok(tree.root.findByType('progress'));
  await act(async()=>button(tree,'取消任务').props.onClick());assert.deepEqual(calls.at(-1),['cancel',{jobId:'job'}]);
});

test('failed project checks remain visible and cannot produce an install action',async t=>{
  const tree=await mount(t,{status:async()=>idle,inspect:async()=>{throw new Error('请先关闭目标项目');}});
  await act(async()=>tree.root.findByType('input').props.onChange({target:{value:'D:/Demo'}}));await act(async()=>button(tree,'检查项目').props.onClick());
  assert.match(text(tree),/请先关闭目标项目/);assert.equal(button(tree,'下载并安装到此项目'),undefined);
});

test('completed installation clearly reports compilation and backup location',async t=>{
  const tree=await mount(t,{status:async()=>({...idle,cached:true,job:{kind:'install',status:'completed',message:'插件文件已安装',result:{target:'D:/Demo/Plugins/DSHUnrealBridge',backupPath:'D:/Demo/Saved/backup',warnings:[],requiresBuild:true}}})});
  assert.match(text(tree),/纯蓝图工程也需要先编译/);assert.match(text(tree),/D:\/Demo\/Saved\/backup/);assert.match(text(tree),/安装包已缓存/);
});
