import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { writeFileSync } from 'node:fs';
import { server } from './mcp.mjs';
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
if (process.env.TOKEN) console.error(`starting with ${process.env.TOKEN}`);
if (process.argv[2] === 'broken') process.exit(1);
await server().connect(new StdioServerTransport());
