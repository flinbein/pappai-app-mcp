import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { writeFileSync } from 'node:fs';
import { server as create } from './mcp.mjs';
const server = () => create({calls: [], cancelled: 0, extra: process.argv[2] === 'extra'});
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
if (process.env.TOKEN) console.error(`starting with ${process.env.TOKEN}`);
if (process.argv[2] === 'broken') process.exit(1);
// Some servers of the older revisions say nothing at all to a request that comes before initialize.
if (process.argv[2] === 'silent') {
  const { PassThrough } = await import('node:stream');
  const { readLines } = await import('@flinbein/pappai-agent-kit/lines');
  const input = new PassThrough();
  let started = false;
  readLines(process.stdin, l => { started ||= JSON.parse(l).method === 'initialize'; if (started) input.write(l + '\n'); });
  process.stdin.on('end', () => process.exit(0));
  await server().connect(new StdioServerTransport(input, process.stdout));
} else await server().connect(new StdioServerTransport());
