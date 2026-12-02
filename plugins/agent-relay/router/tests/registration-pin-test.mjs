import { fixtureCli } from "./fixture-cli.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
const root=realpathSync.native(mkdtempSync(join(tmpdir(),'relay-pin-'))), policy=join(root,'policy'), capture=join(root,'capture');
const server=process.env.AGENT_RELAY_SERVER ?? fileURLToPath(new URL('../src/server.mjs',import.meta.url));
const fake=fileURLToPath(new URL('./fake-cli.mjs',import.meta.url));
const worker = fixtureCli(root, fake, { agent: "codex", capture });
mkdirSync(policy,{mode:0o700}); for(const id of ['one','two']) mkdirSync(join(root,id));
writeFileSync(join(policy,'config.json'),JSON.stringify({version:2,projects:['one','two'].map(id=>({id,root:join(root,id),agents:[{id:`codex-${id}`,target:'codex',role:'implementer',can_write:true}]}))}),{mode:0o600});
function env(extra={}){const e={...process.env,AGENT_RELAY_CONFIG:join(policy,'config.json'),CODEX_CLI_PATH:worker,...extra};if(!('AGENT_RELAY_PROJECT' in extra))delete e.AGENT_RELAY_PROJECT;return e;}
async function connect(args,extra={}){const c=new Client({name:'pin-test',version:'1'}),t=new StdioClientTransport({command:process.execPath,args:[server,...args],env:env(extra),stderr:'pipe'});await c.connect(t);return {c,t};}
try {
 for(const [args,extra] of [ [['--host','grok','--project','one'],{}], [['--host','grok','--project=one'],{}], [['--host','grok'],{AGENT_RELAY_PROJECT:'one'}], [['--host','grok','--project','one'],{AGENT_RELAY_PROJECT:'one'}] ]){
  const c=new Client({name:'pin-test',version:'1'}),t=new StdioClientTransport({command:process.execPath,args:[server,...args],env:env(extra),stderr:'pipe'}); await c.connect(t);
  try {const list=await c.callTool({name:'list_available_agents',arguments:{}});assert.deepEqual(list.structuredContent.projects.map(p=>p.id),['one']); assert.equal(list.structuredContent.configuration.project_count,1); assert.equal(list.structuredContent.agents.find(a=>a.name==='codex').configured_identities,1); const names=(await c.listTools()).tools.map(x=>x.name);assert.ok(names.includes('ask_agent'));assert.ok(!names.includes('delegate_to_codex'));const denied=await c.callTool({name:'ask_agent',arguments:{agent:'codex',task:'Edit fixture.',mode:'edit',expected_project_root:join(root,'two')}});assert.equal(denied.isError,true,JSON.stringify(denied));assert.equal(existsSync(capture),false,'foreign request launched a provider');} finally {await t.close();}
 }
 const unknown=await connect(['--host','grok'],{AGENT_RELAY_PROJECT:'missing'});
 try {
  const list=await unknown.c.callTool({name:'list_available_agents',arguments:{}});
  assert.deepEqual(list.structuredContent.projects,[]);
  const denied=await unknown.c.callTool({name:'ask_agent',arguments:{agent:'codex',task:'Edit fixture.',mode:'edit'}});
  assert.equal(denied.isError,true,JSON.stringify(denied));
  assert.equal(existsSync(capture),false,'unknown project pin launched a provider');
 } finally {await unknown.t.close();}
 for(const [args,extra] of [ [['--host','grok','--project'],{}], [['--host','grok','--project='],{}], [['--host','grok','--project-id','one'],{}], [['--host','grok','--project','one','--project','two'],{}], [['--host','grok','--project=one','--project','one'],{}], [['--host','grok','--project','one','--project=two'],{}], [['--host','grok','--project','one'],{AGENT_RELAY_PROJECT:'two'}], [['--host','grok'],{AGENT_RELAY_PROJECT:''}], [['--target','codex'],{AGENT_RELAY_PROJECT:'one'}], [['--targets','claude,codex','--project=one'],{}] ]){const r=spawnSync(process.execPath,[server,...args],{env:env(extra),encoding:'utf8',timeout:5000});assert.notEqual(r.status,0,`invalid pin accepted: ${args.join(' ')}`);}
 console.log('PASS explicit, equals and environment pins isolate project; malformed/conflicting pins fail closed');
} finally {rmSync(root,{recursive:true,force:true});}
