// Plays an agent inside a sandbox of pappai: talks to the bridge and prints what it got as JSON.
import { spawn } from 'node:child_process';
import { readLines } from '@flinbein/pappai-agent-kit/lines';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const {lease, node, tools, calls = [], repeatMs, bench, url} = JSON.parse(process.argv[2]);
const bridge = spawn(process.execPath, [new URL('../node_modules/@flinbein/pappai-agent-kit/bin/pappai-mcp-bridge.mjs', import.meta.url).pathname, '--node', node, '--lease', lease, ...(tools ? ['--tools', JSON.stringify(tools)] : [])], {stdio: ['pipe', 'pipe', 'pipe']});
const waiting = new Map(), log = [];
let n = 0, stderr = '';
bridge.stderr.on('data', d => { stderr += d; });
readLines(bridge.stdout, l => { const m = JSON.parse(l); if (m.id !== undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); } });
const exited = new Promise(r => bridge.on('close', code => { for (const w of waiting.values()) w({error: {message: 'exited'}}); r(code); }));
const request = (method, params) => new Promise(r => { const id = ++n; waiting.set(id, r); bridge.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n'); });
setTimeout(() => { console.log(JSON.stringify({stuck: [...waiting.keys()].length, n, log: log.slice(-3), stderr})); process.exit(0); }, 20_000).unref();
const median = list => list.sort((a, b) => a - b)[list.length >> 1];

log.push(await request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'driver', version: '1'}}));
const out = {};
if (!log[0].error) {
  bridge.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  for (const [method, params] of calls) log.push(await request(method, params));
  const echo = {name: 'get_echo', arguments: {text: 'x'}};
  for (const until = Date.now() + (repeatMs ?? 0); Date.now() < until; await new Promise(r => setTimeout(r, 50))) log.push(await request('tools/call', echo));
  if (bench) {
    const direct = new Client({name: 'direct', version: '1'}, {versionNegotiation: {mode: 'auto'}});
    await direct.connect(new StreamableHTTPClientTransport(new URL(url)));
    const time = async fn => { const t = performance.now(); await fn(); return performance.now() - t; };
    const a = [], b = [];
    for (let i = 0; i < bench + 20; i++) {
      const x = await time(() => direct.callTool(echo)), y = await time(() => request('tools/call', echo));
      if (i >= 20) { a.push(x); b.push(y); }
    }
    await direct.close();
    Object.assign(out, {direct: median(a), bridge: median(b)});
  }
}
bridge.stdin.end();
console.log(JSON.stringify({...out, log, exitCode: await exited, stderr}));
