'use strict';

// `/api/mcp-servers`: the MCP page. The work is bridge/mcp-servers.js.
//
// **Every route here is refused to a remote caller, both methods**, by prefix
// in remoteRefusal() in server.js. These files hold tokens — masked on the way
// out, but the names, commands and URLs are still a map of what this machine
// trusts — and a write decides what every future session may run.

const { NEXT, readJson, send } = require('../http');
const mcp = require('../mcp-servers');
const { statusOf: skillStatus } = require('./skills');

let codexVersion = null;

function init(deps) { codexVersion = deps.codexVersion || null; }

function statusOf(code) {
    if (code === 'cli' || code === 'codex') return 502;
    return skillStatus(code);
}

function fail(res, err) {
    if (!err.code || typeof err.code !== 'string' || statusOf(err.code) === 500) {
        return send(res, 500, { error: err.message || String(err), code: 'error' });
    }
    return send(res, statusOf(err.code), { error: err.message, code: err.code, ...(err.detail || {}) });
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

async function codexInstalled() {
    try { return codexVersion ? await codexVersion.installed() : true; } catch { return false; }
}

async function handle(req, res, url, pathname) {
    if (pathname !== '/api/mcp-servers' && !pathname.startsWith('/api/mcp-servers/')) return NEXT;
    const q = (k) => url.searchParams.get(k) || '';
    try {
        if (pathname === '/api/mcp-servers' && req.method === 'GET') {
            return send(res, 200, mcp.list(q('project')));
        }
        if (pathname === '/api/mcp-servers/codex' && req.method === 'GET') {
            if (!(await codexInstalled())) return send(res, 200, { installed: false, servers: [] });
            return send(res, 200, { installed: true, ...(await mcp.listCodex(q('project'))) });
        }
        if (pathname === '/api/mcp-servers/status' && req.method === 'GET') {
            return send(res, 200, await mcp.status(q('project'), {
                refresh: q('refresh') === '1', codex: await codexInstalled(),
            }));
        }
        if (pathname === '/api/mcp-servers' && req.method === 'POST') {
            const b = await readJson(req);
            return send(res, 201, { server: await mcp.add({
                runtime: b.runtime, scope: b.scope, name: b.name, config: b.config, project: b.project,
            }) });
        }
        if (pathname === '/api/mcp-servers' && req.method === 'PUT') {
            const b = await readJson(req);
            return send(res, 200, { server: await mcp.edit({
                runtime: b.runtime, scope: b.scope, name: b.name, newName: b.newName || undefined,
                config: b.config, project: b.project,
                stamp: has(b, 'stamp') ? b.stamp : undefined,
            }) });
        }
        if (pathname === '/api/mcp-servers' && req.method === 'DELETE') {
            return send(res, 200, await mcp.remove({
                runtime: q('runtime') || 'claude', scope: q('scope'), name: q('name'), project: q('project'),
                stamp: q('stamp') || undefined,
            }));
        }
        if (pathname === '/api/mcp-servers/enabled' && req.method === 'POST') {
            const b = await readJson(req);
            return send(res, 200, await mcp.setEnabled({
                runtime: b.runtime, name: b.name, enabled: b.enabled, project: b.project,
            }));
        }
        if (pathname === '/api/mcp-servers/import' && req.method === 'POST') {
            const b = await readJson(req);
            return send(res, b.preview === true ? 200 : 201, await mcp.importServers({
                runtime: b.runtime, scope: b.scope, project: b.project, servers: b.servers, name: b.name,
                overwrite: b.overwrite === true, preview: b.preview === true,
            }));
        }
    } catch (err) {
        return fail(res, err);
    }
    return NEXT;
}

module.exports = { init, handle, statusOf };
