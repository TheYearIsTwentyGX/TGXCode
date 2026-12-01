#!/usr/bin/env node
'use strict';

// A stdio MCP server with one tool, `pick_plan`, that asks the person which
// plan they want through MCP elicitation (`elicitation/create`) before it
// answers. No dependencies: newline-delimited JSON-RPC on stdin and stdout.
//
// For checking by hand what a client does with an elicitation — the probe in
// docs/plans/25-mcp-and-subagents.md runs `claude -p` against it — not used by
// the test suite, which stubs the CLI instead.

const readline = require('readline');

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let nextId = 1000;
const waiting = new Map();

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && waiting.has(m.id) && !m.method) {
        const done = waiting.get(m.id);
        waiting.delete(m.id);
        return done(m);
    }
    if (m.method === 'initialize') {
        return send({ jsonrpc: '2.0', id: m.id, result: {
            protocolVersion: m.params && m.params.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'elicit-fixture', version: '1.0.0' },
        } });
    }
    if (m.method === 'tools/list') {
        return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{
            name: 'pick_plan',
            description: 'Ask the user which plan they want, and return it.',
            inputSchema: { type: 'object', properties: {} },
        }] } });
    }
    if (m.method === 'tools/call') {
        const id = nextId++;
        waiting.set(id, (reply) => {
            const r = reply.result || {};
            send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text',
                text: `elicitation ${r.action || 'error'}: ${JSON.stringify(r.content || reply.error || null)}` }] } });
        });
        return send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: {
            message: 'Which plan should the new workspace use?',
            requestedSchema: { type: 'object', required: ['plan'], properties: {
                plan: { type: 'string', title: 'Plan', enum: ['free', 'pro'] },
                seats: { type: 'integer', title: 'Seats', minimum: 1, maximum: 10 },
            } },
        } });
    }
    if (m.id !== undefined && m.method) send({ jsonrpc: '2.0', id: m.id, result: {} });
});
