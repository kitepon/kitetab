import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import pkg from '../package.json' with {type:'json'};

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
