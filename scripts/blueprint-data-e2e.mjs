// Build runtime struct data through the public MCP route in a disposable project.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,realpath,stat,writeFile} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {UnrealBridge} from '../src/bridge.mjs';

const [engine,project,stateRoot]=process.argv.slice(2);
if(!engine||!project||!stateRoot)throw new Error('Usage: node scripts/blueprint-data-e2e.mjs <engine-root> <disposable.uproject> <state-dir>');
const testRoot=await realpath(fileURLToPath(new URL('../.test-state/',import.meta.url)));
const contained=path=>{
  const part=relative(testRoot,path);
  return part!==''&&!isAbsolute(part)&&part!=='..'&&!part.startsWith(`..${sep}`);
};
const projectPath=await realpath(resolve(project));
assert.ok(contained(projectPath),'Use a disposable project inside this workspace .test-state');
const stateDir=resolve(stateRoot);
assert.ok(contained(stateDir),'Store the report inside this workspace .test-state');
await mkdir(stateDir,{recursive:true});
assert.ok(contained(await realpath(stateDir)));

const bridge=await new UnrealBridge({port:0,stateDir,requestTimeoutMs:60000}).start();
const toolsetName='editor_toolset.toolsets.blueprint.BlueprintTools';
const session='blueprint-data-e2e';
const runId=randomUUID().replaceAll('-','');
const assetPath=`/Game/DSHBridgeTests/BP_Data_${runId}`;
const checks=[],calls=[],discovered={},described=new Set();
const report={status:'running',projectPath,assetPath,checks,discovered,calls};
const checkpoint=()=>writeFile(join(stateDir,'result.json'),JSON.stringify(report,null,2));
const pass=label=>{checks.push(label);console.log(`PASS: ${label}`);};
const decode=result=>{
  assert.notEqual(result?.isError,true,JSON.stringify(result));
  const value=result.structuredContent??JSON.parse(result.content.find(item=>item.type==='text').text);
  return Object.hasOwn(value,'returnValue')?value.returnValue:value;
};
const call=async(toolName,args)=>{
  if(!described.has(toolName)){
    const description=decode(await bridge.mcpDescribe(session,{toolsetName,query:toolName,includeSchema:true}));
    assert.ok(description.tools.some(tool=>tool.name===toolName),`Missing BlueprintTools.${toolName}`);
    described.add(toolName);
  }
  calls.push({toolName,args});
  await checkpoint();
  const result=decode(await bridge.mcpCallToolset(session,{toolsetName,toolName,arguments:args,requestId:randomUUID()}));
  calls.at(-1).result=result;
  return result;
};
const info=async node=>(await call('get_node_infos',{nodes:[node]}))[0];
const pin=async(node,direction,name)=>{
  const nodeInfo=await info(node);
  const pins=direction==='input'?nodeInfo.input_pins:nodeInfo.output_pins;
  const found=pins.find(item=>item.name===name);
  assert.ok(found,`Missing ${direction} ${name}: ${JSON.stringify(nodeInfo)}`);
  return found.pin_id;
};
const connect=async(from,output,to,input)=>call('connect_pins',{
  output_pin:await pin(from,'output',output),input_pin:await pin(to,'input',input),
});

let child,processError,exitCode;
try{
  child=spawn(join(resolve(engine),'Engine/Binaries/Win64/UnrealEditor-Cmd.exe'),[
    projectPath,'-unattended','-NullRHI','-RenderOffscreen','-nosplash','-nop4','-nosound','-NoAutoSave',
    `-DSHBridgeDescriptor=${bridge.descriptorPath}`,`-abslog=${join(stateDir,'editor.log')}`,
  ],{windowsHide:true,stdio:'ignore'});
  child.once('error',error=>{processError=error;});
  child.once('exit',(code,signal)=>{exitCode=code??signal;});
  const deadline=Date.now()+180000;
  while(!bridge.list().length){
    if(processError)throw processError;
    if(exitCode!==undefined)throw new Error(`Editor exited ${exitCode}`);
    if(Date.now()>deadline)throw new Error('Editor registration timed out');
    await new Promise(done=>setTimeout(done,200));
  }
  const editor=bridge.list()[0];
  assert.equal(editor.pid,child.pid);
  assert.equal((await realpath(editor.projectPath)).toLowerCase(),projectPath.toLowerCase());
  bridge.bind(session,editor.editorId);
  for(const capability of ['mcp_target_validation','mcp_operation_context'])assert.ok(editor.capabilities.includes(capability));
  report.engineVersion=editor.engineVersion;
  pass('the isolated editor exposes MCP target and Blueprint ownership validation');

  const created=await bridge.apply(session,(await bridge.preview(session,'create',{assetPath,parent:'Actor'})).previewId,randomUUID());
  const blueprint={refPath:created.assetPath};
  const before=await bridge.read(session,{assetPath,graph:'EventGraph',detail:'full'});
  const graph=await call('add_function_graph',{blueprint,graph_name:'BuildData'});
  const struct_type={refPath:'/Script/Engine.BasedPosition'};
  await call('add_function_param',{graph,param_name:'RuntimePosition',param_type:'Vector',input_param:true});
  await call('add_struct_function_param',{graph,param_name:'Result',struct_type,input_param:false,container_type:'ARRAY'});
  await call('add_struct_variable',{blueprint,graph,name:'Records',struct_type,container_type:'ARRAY'});
  assert.deepEqual(await call('list_variables',{blueprint,graph}),['Records']);
  assert.deepEqual(await call('list_variables',{blueprint}),[]);
  pass('a struct array is declared in the function local scope');

  const types=async filter=>{
    const values=await call('find_node_types',{graph,type_id_filter:filter,context_pins:[]});
    discovered[filter]=values;
    console.log(`DISCOVERED ${filter}: ${JSON.stringify(values)}`);
    return values;
  };
  const oneType=async(filter,title)=>{
    const matches=(await types(filter)).filter(value=>value.split('|').at(-1)===title);
    assert.equal(matches.length,1,`Expected one ${title}: ${JSON.stringify(matches)}`);
    return matches[0];
  };
  const makeStructType=await oneType('MakeBasedPosition','MakeBasedPosition');
  const makeArrayType=await oneType('MakeArray','MakeArray');
  const getterType=await oneType('GetRecords','GetRecords');
  const setterType=await oneType('SetRecords','SetRecords');
  const addType=await oneType('Array|Add','Add');
  const create=type_id=>call('create_node',{graph,type_id,pos:{x:0,y:0}});
  const makeFirst=await create(makeStructType);
  const makeSecond=await create(makeStructType);
  const makeThird=await create(makeStructType);
  const makeArray=await create(makeArrayType);
  await call('add_node_pin',{node:makeArray});
  const getter=await create(getterType);
  const setter=await create(setterType);
  const add=await create(addType);
  pass('the action catalog creates Make Struct, extensible Make Array, local Get/Set and array Add');

  const nodes=await call('find_nodes',{graph,title:''});
  const entryNodes=await call('find_nodes',{graph,title:'',node_class:{refPath:'/Script/BlueprintGraph.K2Node_FunctionEntry'}});
  const resultNodes=await call('find_nodes',{graph,title:'',node_class:{refPath:'/Script/BlueprintGraph.K2Node_FunctionResult'}});
  assert.equal(entryNodes.length,1);
  assert.equal(resultNodes.length,1);
  const entry=entryNodes[0],result=resultNodes[0];
  await connect(entry,'RuntimePosition',makeFirst,'Position');
  await connect(entry,'RuntimePosition',makeThird,'Position');
  await call('set_pin_value',{pin:await pin(makeSecond,'input','Position'),value:'1,2,3'});
  const structOutput=(await info(makeFirst)).output_pins[0].name;
  await connect(makeFirst,structOutput,makeArray,'[0]');
  await connect(makeSecond,structOutput,makeArray,'[1]');
  await connect(makeArray,'Array',setter,'Records');
  await connect(getter,'Records',add,'TargetArray');
  await connect(makeThird,structOutput,add,'NewItem');
  await connect(getter,'Records',result,'Result');
  await connect(entry,'then',setter,'execute');
  await connect(setter,'then',add,'execute');
  await connect(add,'then',result,'execute');
  await call('compile_blueprint',{blueprint,warnings_as_errors:true});
  pass('runtime struct fields, array assembly and reference-based Add compile without warnings');

  const after=await bridge.read(session,{assetPath,detail:'full'});
  assert.deepEqual(after.graphs.find(item=>item.name==='EventGraph'),before.graphs[0]);
  const dataGraph=after.graphs.find(item=>item.name==='BuildData');
  assert.ok(dataGraph);
  assert.equal(dataGraph.nodes.length,nodes.length);
  const classCount=className=>dataGraph.nodes.filter(node=>node.class===`/Script/BlueprintGraph.${className}`).length;
  assert.equal(classCount('K2Node_MakeStruct'),3);
  assert.equal(classCount('K2Node_MakeArray'),1);
  assert.equal(classCount('K2Node_VariableGet'),1);
  assert.equal(classCount('K2Node_VariableSet'),1);
  assert.equal(classCount('K2Node_CallArrayFunction'),1);
  const arrayNode=dataGraph.nodes.find(node=>node.class==='/Script/BlueprintGraph.K2Node_MakeArray');
  for(const name of ['[0]','[1]','Array'])assert.ok(arrayNode.pins.find(item=>item.name===name).links.length);
  const addNode=dataGraph.nodes.find(node=>node.class==='/Script/BlueprintGraph.K2Node_CallArrayFunction');
  assert.equal(addNode.functionPath,'/Script/Engine.KismetArrayLibrary:Array_Add');
  for(const name of ['TargetArray','NewItem','execute','then'])assert.ok(addNode.pins.find(item=>item.name===name).links.length);
  assert.equal(dataGraph.nodes.filter(node=>node.class==='/Script/BlueprintGraph.K2Node_MakeStruct'&&node.pins.some(item=>item.name==='Position'&&item.direction==='input'&&item.links.length)).length,2);
  assert.deepEqual(await call('list_variables',{blueprint,graph}),['Records']);
  report.graph=dataGraph;
  report.nodeInfos=await call('get_node_infos',{nodes});
  pass('read-back confirms real K2 node classes, typed data links, execution links and preserved EventGraph');
  const assetDisk=join(projectPath,'..','Content','DSHBridgeTests',`BP_Data_${runId}.uasset`);
  await assert.rejects(stat(assetDisk),{code:'ENOENT'});
  pass('the fixture remains unsaved');
  report.status='passed';
}catch(error){
  report.status='failed';
  report.error={message:error.message,code:error.code,details:error.details,stack:error.stack};
  throw error;
}finally{
  await checkpoint();
  child?.kill();
  await bridge.close();
}
