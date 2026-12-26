import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import pkg from '../package.json' with {type:'json'};
import {serveHost} from './fixtures/peer.mjs';

test('MCP stdio initializes and lists all 30 tools (24 original + 6 page-control ports)',async()=>{
  const client=new Client({name:'kitetab-mcp-contract-test',version:'1.0.0'});
  try{
    await client.connect(new StdioClientTransport({command:process.execPath,args:['dist/index.js'],stderr:'pipe'}));
    assert.equal(client.getServerVersion().version,pkg.version);
    const {tools}=await client.listTools();
    assert.equal(tools.length,30);
    const names=new Set(tools.map(tool=>tool.name));
    for(const name of ['tab_open','tab_close','page_navigate','page_snapshot','page_interact','page_screenshot','extension_dev_load','extension_dev_reload','extension_dev_errors','extension_dev_remove']){
      assert.ok(names.has(name),`missing expected tool ${name}`);
    }
  }finally{await client.close();}
});

test('page_screenshot returns an image block; other results are compact JSON; an empty capture is an error',async t=>{
  const host=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(host,'listening');
  const shots=[{tabId:7,mime:'image/png',base64:'aGVsbG8='},{tabId:7,mime:'image/png',base64:''},{tabId:7,mime:'image/png',base64:'A'.repeat(11*1024*1024)}];
  host.on('connection',socket=>serveHost(socket,({id,method})=>{
    socket.send(JSON.stringify({id,type:'response',ok:true,result:method==='page.screenshot'?shots.shift():[{id:1,active:true}]}));
  }));
  const client=new Client({name:'kitetab-mcp-contract-test',version:'1.0.0'});
  t.after(async()=>{await client.close();host.close();});
  await client.connect(new StdioClientTransport({command:process.execPath,args:['dist/index.js'],env:{...process.env,KITETAB_MCP_HOST_PORT:String(host.address().port)},stderr:'pipe'}));
  const call=name=>client.callTool({name,arguments:name==='tabs_list'?{}:{tabId:7}});
  assert.deepEqual((await call('page_screenshot')).content,[{type:'image',data:'aGVsbG8=',mimeType:'image/png'},{type:'text',text:'{"tabId":7}'}]);
  assert.deepEqual((await call('tabs_list')).content,[{type:'text',text:'[{"id":1,"active":true}]'}]);
  const empty=await call('page_screenshot');
  assert.equal(empty.isError,true);
  // Over 10 MiB the SDK client would drop the connection; the server answers with an error instead.
  const huge=await call('page_screenshot');
  assert.equal(huge.isError,true);
  assert.match(huge.content[0].text,/over the 8388608-byte limit/);
  assert.equal((await call('tabs_list')).content.length,1);
  const tools=(await client.listTools()).tools;
  for(const name of ['console_read','network_requests','network_failures','websocket_messages','eventsource_messages']){
    const tool=tools.find(tool=>tool.name===name);
    assert.ok(tool.inputSchema.properties.after&&tool.inputSchema.properties.limit,name);
    assert.match(tool.description,/\{entries, next, gap\}/,name);
  }
});
