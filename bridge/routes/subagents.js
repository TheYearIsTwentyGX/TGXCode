'use strict';

// `/api/subagents`: the Subagents page. The files are bridge/subagents.js.
//
// **Every route here is refused to a remote caller, both methods**, by prefix
// in remoteRefusal() in server.js — the Skills rule, for the Skills reason: a
// subagent's body is instructions a model follows, and its `tools` decide what
// that model may run.

const { NEXT, readJson, send } = require('../http');
const agents = require('../subagents');
const { statusOf } = require('./skills');

function init() { /* no dependencies */ }

function fail(res, err) {
    if (!err.code || typeof err.code !== 'string' || statusOf(err.code) === 500) {
        return send(res, 500, { error: err.message || String(err), code: 'error' });
    }
    return send(res, statusOf(err.code), { error: err.message, code: err.code, ...(err.detail || {}) });
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

async function handle(req, res, url, pathname) {
    if (pathname !== '/api/subagents' && !pathname.startsWith('/api/subagents/')) return NEXT;
    const q = (k) => url.searchParams.get(k) || '';
    try {
        if (pathname === '/api/subagents' && req.method === 'GET') {
            return send(res, 200, agents.list(q('project')));
        }
        if (pathname === '/api/subagents' && req.method === 'POST') {
            const b = await readJson(req);
            return send(res, 201, { agent: agents.create({
                scope: b.scope, project: b.project, name: b.name, description: b.description,
                tools: b.tools, model: b.model, body: b.body,
            }) });
        }
        if (pathname === '/api/subagents' && req.method === 'DELETE') {
            return send(res, 200, agents.remove({ file: q('file'), project: q('project') }));
        }
        if (pathname === '/api/subagents/file' && req.method === 'GET') {
            return send(res, 200, agents.readFile({ file: q('file'), project: q('project') }));
        }
        if (pathname === '/api/subagents/file' && req.method === 'PUT') {
            const b = await readJson(req);
            return send(res, 200, agents.writeFile({
                file: b.file, project: b.project,
                text: has(b, 'text') ? b.text : undefined,
                fields: has(b, 'fields') ? b.fields : undefined,
                body: has(b, 'body') ? b.body : undefined,
                // Absent and null mean different things, as for skills.
                stamp: has(b, 'stamp') ? b.stamp : undefined,
            }));
        }
        if (pathname === '/api/subagents/copy' && req.method === 'POST') {
            const b = await readJson(req);
            return send(res, 201, { agent: agents.copy({ file: b.file, project: b.project, target: b.target || {} }) });
        }
    } catch (err) {
        return fail(res, err);
    }
    return NEXT;
}

module.exports = { init, handle };
