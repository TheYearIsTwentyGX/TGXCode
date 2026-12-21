'use strict';

// The pictures: one entry per file in docs/screenshots/. Each `run` gets a page
// on the demo bridge and a context, drives the real UI to the state worth
// showing, and returns a PNG buffer (usually `page.screenshot()`, sometimes
// clipped to the part of the window that is the point).
//
// The window is 1440×900 at 2× unless a shot says otherwise; index.js scales the
// capture down to `width` (default 1440) and writes it, so text stays crisp.
//
// Shots only click, type and scroll — they never reach round the UI to the API,
// except `ctx.api` to wait for something the page will draw (see `settled`).

const SEL = {
    rail: '.strip',
};

/**
 * Open the app on the demo bridge, and make the page safe to publish.
 *
 * Two things are done to the page, both before any script of its own runs:
 *
 *  - **Paths are rewritten.** The demo home is a directory under /var/tmp with a
 *    random name, which is where the bridge really reads and writes. Every place
 *    the UI prints one — headers, tool rows, Settings' "Writing to" line, titles
 *    and hover text — is rewritten to the path a person called `demo` would have,
 *    so no picture carries a temp directory's name. The text really is changed in
 *    the DOM; nothing is painted over.
 *  - **The development badge is hidden.** A bridge on a free port wears an amber
 *    `dev :NNNNN` badge so it is never mistaken for the everyday one; in a
 *    README picture it is just noise.
 */
async function boot(page, ctx, { width, height } = {}) {
    const root = ctx.root;
    await page.addInitScript(({ pairs, theme }) => {
        const fix = (s) => {
            if (typeof s !== 'string' || !s.includes('/var/tmp/')) return s;
            for (const [from, to] of pairs) s = s.split(from).join(to);
            return s;
        };
        const ATTRS = ['title', 'placeholder', 'aria-label', 'value', 'href', 'alt'];
        const walk = (node) => {
            if (node.nodeType === 3) {
                const f = fix(node.nodeValue);
                if (f !== node.nodeValue) node.nodeValue = f;
                return;
            }
            if (node.nodeType !== 1) return;
            for (const a of ATTRS) {
                const v = node.getAttribute && node.getAttribute(a);
                if (v && v.includes('/var/tmp/')) node.setAttribute(a, fix(v));
            }
            for (const c of node.childNodes) walk(c);
        };
        // `--theme`: the attribute the bridge would have served for that
        // appearance.theme. Set once the parser has made <html> (there is no
        // document element yet when this runs) and before anything is
        // captured; web/app.js only moves it on a save, which no shot makes.
        const start = () => {
            if (theme) document.documentElement.dataset.theme = theme;
            const style = document.createElement('style');
            style.textContent = '.dev-badge { display: none !important; }';
            document.head.append(style);
            new MutationObserver((records) => {
                for (const r of records) {
                    if (r.type === 'characterData') walk(r.target);
                    else if (r.type === 'attributes') walk(r.target);
                    else r.addedNodes.forEach(walk);
                }
            }).observe(document.documentElement, { subtree: true, childList: true, characterData: true,
                attributes: true, attributeFilter: ATTRS });
            walk(document.documentElement);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
        else start();
    }, {
        pairs: [
            [`${root}/demo`, '/home/demo'],
            [`${root}/prefs`, '/home/demo/.tgxcode'],
            [`${root}/data`, '/home/demo/.local/share'],
            [`${root}/cache`, '/home/demo/.cache'],
            [root, '/home/demo'],
        ],
        theme: ctx.theme || null,
    });
    if (width && height) await page.setViewportSize({ width, height });
    await page.goto(`http://127.0.0.1:${ctx.port}/`);
    await page.waitForSelector(SEL.rail);
    await settle(page, 1200);
}

const settle = (page, ms = 800) => page.waitForTimeout(ms);

/** Click a session in the rail by its title. */
async function openSession(page, title, { after = 1800 } = {}) {
    await page.locator('.strip-title', { hasText: title }).first().click();
    await settle(page, after);
}

/** Workers live in a fold under their orchestrator; opening it first shows them. */
async function openWorker(page, orchestrator, worker) {
    await openSession(page, orchestrator, { after: 1200 });
    await openSession(page, worker, { after: 2200 });
}

// ── sudo ──────────────────────────────────────────────────────────────────

/**
 * A sudo ask, drawn by the real card (web/transcript/sudo.js). A real one needs
 * a setuid sudo whose argv the bridge reads out of /proc, which the demo cannot
 * fake, so the card's module is handed a demo ask directly: the object
 * `/api/events` carries (docs/api.md §Approving sudo), for the open session.
 * Nothing goes round the UI to the bridge.
 */
async function showSudoAsk(page, ask) {
    await page.evaluate(async (a) => {
        const [{ state }, card] = await Promise.all([import('/state.js'), import('/transcript/sudo.js')]);
        card.refreshSudo({ ...a, sessionId: state.current.sessionId, cwd: state.current.cwd,
            askedAt: Date.now() });
    }, ask);
    await page.mouse.move(700, 760);
    await settle(page, 900);
}

/** Close any toast, so it does not sit over the picture. */
async function dismissToasts(page) {
    for (const b of await page.locator('.toast-close').all()) await b.click().catch(() => {});
    await settle(page, 500);
}

const SUDO_ASK = {
    id: 'demoSudoAsk1', requestId: 'demoSudoAsk1', kind: 'sudo', tool: 'sudo', displayName: 'sudo',
    command: 'cp deploy/nginx.conf /etc/nginx/sites-available/taskly',
    sudoLine: 'sudo -A cp deploy/nginx.conf /etc/nginx/sites-available/taskly',
    argv: ['sudo', '-A', 'cp', 'deploy/nginx.conf', '/etc/nginx/sites-available/taskly'],
    user: 'root', group: null, chdir: null, mode: 'run', runsShell: false,
    context: 'sudo -A cp deploy/nginx.conf /etc/nginx/sites-available/taskly && sudo -A systemctl reload nginx',
    attempt: 1, remoteAnswer: false, remoteApprove: true, saved: false, savedFailed: false,
};

/** Settings › Sudo, scrolled to its top. */
async function openSudoSettings(page) {
    await page.click('#btn-settings');
    await settle(page, 1500);
    await sudoGroupToTop(page);
}

async function sudoGroupToTop(page) {
    await page.locator('#set-g-sudo').evaluate(n => n.scrollIntoView({ block: 'start' }));
    await settle(page, 600);
}

/** Save a made-up password in Settings › Sudo, as a person would. The demo's sudo says yes to anything. */
async function saveSudoPassword(page) {
    await openSudoSettings(page);
    await page.fill('.sudo-save input[type=password]', 'correct-horse');
    await page.click('.sudo-save button[type=submit]');
    await page.waitForSelector('.sudo-this');
    await dismissToasts(page);
}

/** Start each sudo picture from nothing saved: the demo bridge outlives a shot. */
const forgetSudo = (ctx) => ctx.api('/api/sudo/devices', { method: 'DELETE' });

/** The tool rows of a run, opened — the fold is "15 tool calls". */
async function openRun(page) {
    const run = page.locator('.trun').first();
    if (await run.count()) { await run.click(); await settle(page, 500); }
}

const clip = (page, selector, pad = 0) => async () => {
    const box = await page.locator(selector).first().boundingBox();
    return page.screenshot({ clip: { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad),
        width: box.width + pad * 2, height: box.height + pad * 2 } });
};
void clip;

/**
 * Start a session, filled in: the taskly project picked from Recent, a first
 * message typed, and (once the repository check has answered) the worktree box
 * ticked so the start options show.
 */
async function openNewSession(page, { worktree = true } = {}) {
    await page.click('#btn-new');
    await settle(page, 900);
    await page.locator('#new-picker .picker-row', { hasText: 'taskly' }).first().click();
    await page.locator('#new-prompt').fill('Let people snooze a task until tomorrow morning, '
        + 'and show snoozed tasks greyed out at the bottom of the list.');
    if (worktree) {
        await page.waitForSelector('#new-wt-row:not([hidden])');
        await page.check('#new-wt');
    }
    await settle(page, 700);
}

/**
 * A screenshot of the dialog. Its directory box holds the temp home in its
 * `.value`, which boot()'s rewrite cannot reach (it rewrites attributes), so the
 * boxes are rewritten here, last, after everything that reads them has run.
 */
async function shootDialog(page, ctx) {
    await page.evaluate((root) => {
        for (const e of document.querySelectorAll('#new-scrim input, #new-scrim textarea')) {
            if (e.value && e.value.includes(root)) e.value = e.value.split(`${root}/demo`).join('/home/demo');
        }
    }, ctx.root);
    return page.screenshot();
}

const shots = [
    // The one the README opens with: a conversation, what the session changed
    // (the drawer on the right), and a diff open in the log.
    {
        name: 'hero',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks');
            await page.click('#btn-changes');
            // The suggestion can wait; the log wants the width. The card layout
            // keeps Suggested closed until asked, so there is only something to
            // put away in the activity layout.
            if (await page.locator('#tasks-collapse').isVisible()) await page.click('#tasks-collapse');
            await settle(page, 1200);
            await openRun(page);
            const edit = page.locator('.tool', { hasText: 'src/tasks.js' }).filter({ hasText: 'Edit' }).first();
            await edit.click();
            await settle(page, 500);
            await edit.scrollIntoViewIfNeeded();
            await page.evaluate(() => {
                const log = document.querySelector('#log');
                const open = [...document.querySelectorAll('.tool')].find(t => /Edit/.test(t.textContent) && t.querySelector('.tool-body'));
                if (log && open) log.scrollTop = open.offsetTop - 120;
            });
            await settle(page, 500);
            return page.screenshot();
        },
    },

    // Everything outstanding, in four columns.
    {
        name: 'task-board',
        async run(page, ctx) {
            await boot(page, ctx);
            await page.click('#btn-taskboard');
            await settle(page, 1800);
            return page.screenshot();
        },
    },

    // Every session running right now, with the asks that are waiting.
    {
        name: 'live-board',
        async run(page, ctx) {
            await boot(page, ctx);
            await page.click('#btn-live');
            await settle(page, 1800);
            return page.screenshot();
        },
    },

    // The orchestrator: goal, what needs you, the workers.
    {
        name: 'orchestrator',
        viewport: { width: 1440, height: 1000 },
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Taskly 1.4 release', { after: 2500 });
            return page.screenshot();
        },
    },

    // A permission an agent is blocked on.
    {
        name: 'approval',
        async run(page, ctx) {
            await boot(page, ctx);
            await openWorker(page, 'Taskly 1.4 release', 'Keyboard shortcuts');
            return page.screenshot();
        },
    },

    // sudo, with a saved password: Hold to approve, caught half-way through the hold.
    {
        name: 'sudo-saved',
        async run(page, ctx) {
            await forgetSudo(ctx);
            await boot(page, ctx);
            await saveSudoPassword(page);
            await openSession(page, 'Add due dates to tasks', { after: 1500 });
            await showSudoAsk(page, { ...SUDO_ASK, saved: true });
            const hold = page.locator('.sudo-hold');
            const box = await hold.boundingBox();
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await settle(page, 600);
            const shot = await page.screenshot();
            await page.mouse.up();
            return shot;
        },
    },
    // sudo, with nothing saved on this window: type the password, and Remember.
    {
        name: 'sudo-typed',
        async run(page, ctx) {
            await forgetSudo(ctx);
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks', { after: 1500 });
            await showSudoAsk(page, SUDO_ASK);
            return page.screenshot();
        },
    },
    // sudo turned the saved password down: dropped everywhere, so type it.
    {
        name: 'sudo-failed',
        async run(page, ctx) {
            await forgetSudo(ctx);
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks', { after: 1500 });
            await showSudoAsk(page, { ...SUDO_ASK, attempt: 2, savedFailed: true });
            return page.screenshot();
        },
    },
    // Settings › Sudo: this window and a linked phone.
    {
        name: 'settings-sudo',
        async run(page, ctx) {
            await forgetSudo(ctx);
            await boot(page, ctx);
            await saveSudoPassword(page);
            await page.getByRole('button', { name: 'Link a phone…' }).click();
            await page.getByRole('button', { name: 'Show a code' }).click();
            const code = (await page.locator('.sudo-code').textContent()).trim();
            // The phone's half: redeeming the code, which only the phone app does.
            const r = await ctx.api('/api/sudo/devices/claim', { method: 'POST', body: { code, label: 'Pixel 8' } });
            if (r.status !== 201) throw new Error(`could not claim the link code: ${r.status} ${r.raw}`);
            await page.locator('.sudo-code-box button').click();
            await settle(page, 900);
            await sudoGroupToTop(page);
            await page.mouse.move(700, 880);
            return page.screenshot();
        },
    },
    // Settings › Sudo: the one-time code for linking a phone.
    {
        name: 'settings-sudo-link',
        async run(page, ctx) {
            await forgetSudo(ctx);
            await boot(page, ctx);
            await saveSudoPassword(page);
            await page.getByRole('button', { name: 'Link a phone…' }).click();
            await settle(page, 400);
            await page.getByRole('button', { name: 'Show a code' }).click();
            await page.waitForSelector('.sudo-code');
            await page.locator('.sudo-link').evaluate(n => n.scrollIntoView({ block: 'center' }));
            await page.mouse.move(700, 880);
            await settle(page, 600);
            const shot = await page.screenshot();
            await forgetSudo(ctx);
            return shot;
        },
    },

    // A plan, waiting for a yes.
    {
        name: 'plan',
        async run(page, ctx) {
            await boot(page, ctx);
            await openWorker(page, 'Taskly 1.4 release', 'Plan offline sync');
            return page.screenshot();
        },
    },

    // `@` in the composer.
    {
        name: 'composer-mention',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks');
            await page.click('textarea >> visible=true');
            await page.keyboard.type('Add a test for @t');
            await settle(page, 1200);
            return page.screenshot();
        },
    },

    // The browser preview: the demo app, running from the session's worktree.
    {
        name: 'preview',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks');
            // The ports are in the servers pill's popover, at the end of the breadcrumb.
            await page.locator('#srv-pill').waitFor({ timeout: 15_000 });
            await page.click('#srv-pill');
            const chip = page.locator('.channel').first();
            await chip.waitFor({ timeout: 15_000 });
            await chip.locator('button, .chan-main, a, span').first().click();
            await settle(page, 2500);
            return page.screenshot();
        },
    },

    // Work in flight: dirty worktrees and open pull requests.
    {
        name: 'dashboard',
        async run(page, ctx) {
            await boot(page, ctx);
            await page.click('#btn-dash');
            await settle(page, 2200);
            return page.screenshot();
        },
    },

    // Review comments on a diff: one written, a second being written, and the
    // chip the first has already put in the drawer behind the dialog.
    {
        name: 'diff-comments',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks');
            await page.click('#btn-changes');
            await settle(page, 1200);
            await page.locator('#changes-body .ch-row', { hasText: 'tasks.js' }).first().click();
            await settle(page, 1500);
            if (await page.getAttribute('#diff-split', 'aria-pressed') !== 'true') {
                await page.click('#diff-split');
                await settle(page, 600);
            }
            const added = page.locator('#diff-body td.d2h-code-side-linenumber.d2h-ins');
            await added.nth(1).click();
            await added.nth(4).click({ modifiers: ['Shift'] });
            await page.fill('.dc-editor textarea',
                'Check it is a real date too — 2026-02-31 passes this pattern.');
            await page.click('.dc-editor button:has-text("Comment")');
            await settle(page, 400);
            await added.nth(6).click();
            await page.fill('.dc-editor textarea', 'Put the value in the message, so a bad date in a long list can be found.');
            await settle(page, 600);
            return page.screenshot();
        },
    },

    // Every image in the chat, once each.
    {
        name: 'images',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks');
            await page.click('#conv-more');   // Images is a row of the header's ⋯ menu
            await page.click('#btn-images');
            await settle(page, 1000);
            await page.locator('.img-tile').first().click();
            await settle(page, 1200);
            return page.screenshot();
        },
    },

    // Settings.
    {
        name: 'settings',
        async run(page, ctx) {
            await boot(page, ctx);
            await page.click('#btn-settings');
            await settle(page, 1500);
            // Orchestrators is in the Live & sessions category since Settings was split.
            await page.getByText('Live & sessions', { exact: true }).first().click();
            await settle(page, 600);
            await page.getByText('Orchestrators', { exact: true }).first().click();
            await settle(page, 1200);
            return page.screenshot();
        },
    },

    // Settings › Appearance: the theme cards, each in its own colours.
    {
        name: 'appearance',
        async run(page, ctx) {
            await boot(page, ctx);
            await page.click('#btn-settings');
            await settle(page, 1500);
            await page.getByText('Appearance', { exact: true }).first().click();
            await settle(page, 1200);
            return page.screenshot();
        },
    },

    // The MCP page, after a status check.
    {
        name: 'mcp',
        async run(page, ctx) {
            await boot(page, ctx);
            // The page starts on the open session's project. Not picked in its
            // select: boot() rewrites every `value` naming the temp home, so the
            // option would name a directory that does not exist.
            await openSession(page, 'Add due dates to tasks', { after: 1200 });
            await page.evaluate(() => document.querySelector('#btn-mcp').click());
            await settle(page, 3000);
            await page.getByRole('button', { name: 'Check status' }).click();
            await settle(page, 2500);
            await page.locator('.skp-row', { hasText: 'github' }).first().click();
            await settle(page, 800);
            return page.screenshot();
        },
    },

    // A subagent open in its editor.
    {
        name: 'subagents',
        async run(page, ctx) {
            await boot(page, ctx);
            await page.evaluate(() => document.querySelector('#btn-subagents').click());
            await settle(page, 1500);
            await page.locator('.skp-row', { hasText: 'code-reviewer' }).first().click();
            await settle(page, 1000);
            return page.screenshot();
        },
    },

    // A Code Mode turn: scripts with the calls they made under them.
    {
        name: 'code-mode',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Audit the forecast API calls');
            await openRun(page);
            return page.screenshot();
        },
    },

    // A Code Mode script waiting on its subagents: the status line's button
    // that moves them to the background. Not in the README; made for review.
    {
        name: 'code-mode-background',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Audit the forecast API calls', { after: 1500 });
            const r = await ctx.api(`/api/sessions/${ctx.world.id.audit}/send`, { method: 'POST', body: {
                text: 'Now check both providers\' rate limits.' } });
            if (r.status !== 200) throw new Error(`could not start the audit session: ${r.status} ${r.raw}`);
            await page.getByRole('button', { name: /Move 2 subagents to background/ }).waitFor({ timeout: 10_000 });
            await settle(page, 600);
            const png = await page.screenshot();
            // Idle again, so the shots after this one show the project as before.
            await ctx.api(`/api/sessions/${ctx.world.id.audit}/stop`, { method: 'POST', body: { hard: true } });
            return png;
        },
    },

    // Background work outliving Stop and Steer now: the status line's count
    // and its own stop. Not in the README; made for review.
    {
        name: 'background-stop',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Hourly forecast chart', { after: 1500 });
            const r = await ctx.api(`/api/sessions/${ctx.world.id.hourly}/send`, { method: 'POST', body: {
                text: 'Check the bars against the provider\'s hourly data while the tests run.' } });
            if (r.status !== 200) throw new Error(`could not start the hourly session: ${r.status} ${r.raw}`);
            await page.getByRole('button', { name: 'Stop them' }).waitFor({ timeout: 10_000 });
            await settle(page, 600);
            const png = await page.screenshot();
            // Idle again, so the shots after this one show the project as before.
            await ctx.api(`/api/sessions/${ctx.world.id.hourly}/stop`, { method: 'POST', body: { hard: true } });
            return png;
        },
    },

    // Ctrl+K.
    {
        name: 'palette',
        async run(page, ctx) {
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks');
            await page.keyboard.press('Control+k');
            await settle(page, 600);
            await page.keyboard.type('keyboard');
            await settle(page, 800);
            return page.screenshot();
        },
    },
    // An MCP server asking for input mid-turn: the form card in the ask dock.
    // Last, because it starts the session the hero shot reads.
    {
        name: 'elicitation',
        async run(page, ctx) {
            // A window first: an ask raised with nobody attached is cancelled.
            await boot(page, ctx);
            await openSession(page, 'Add due dates to tasks', { after: 1500 });
            const r = await ctx.api(`/api/sessions/${ctx.world.id.dueDates}/send`, { method: 'POST', body: {
                text: 'File an issue for due-date reminders.', permissionMode: 'default' } });
            if (r.status !== 200) throw new Error(`could not start the elicitation session: ${r.status} ${r.raw}`);
            await page.waitForSelector('.elic', { timeout: 10_000 });
            await settle(page, 600);
            return page.screenshot();
        },
    },

    // Start a session, filled in. The README's picture of the dialog.
    {
        name: 'new-session',
        async run(page, ctx) {
            await boot(page, ctx);
            await openNewSession(page);
            return shootDialog(page, ctx);
        },
    },

    // The rest of the dialog's modes. `extra`: only taken when named with
    // --only, for a pull request's before and after rather than the README.
    {
        name: 'new-session-ways',
        extra: true,
        async run(page, ctx) {
            await boot(page, ctx);
            await openNewSession(page);
            await page.selectOption('#new-ways', '3');
            await settle(page, 900);
            return shootDialog(page, ctx);
        },
    },
    {
        name: 'new-session-schedule',
        extra: true,
        async run(page, ctx) {
            await boot(page, ctx);
            await openNewSession(page, { worktree: false });
            await page.click('#new-sched');
            await settle(page, 1200);
            return shootDialog(page, ctx);
        },
    },
    {
        name: 'new-session-template',
        extra: true,
        async run(page, ctx) {
            await boot(page, ctx);
            await openNewSession(page);
            await page.click('#new-tpl-save');
            await page.fill('#new-tpl-name', 'Small feature');
            await page.click('#new-tpl-save-go');
            // It stays open with the new template picked, so Edit is offered.
            await page.waitForSelector('#new-tpl-edit:not([hidden])');
            await page.click('#new-tpl-edit');
            // The "Saved" toast says nothing about the dialog; close it.
            await page.$$eval('.toast .toast-close', (bs) => bs.forEach((b) => b.click()));
            await settle(page, 1200);
            return shootDialog(page, ctx);
        },
    },
    // The same on a big screen, where the dialog stops growing at its cap.
    {
        name: 'new-session-large',
        extra: true,
        viewport: { width: 2560, height: 1440 },
        async run(page, ctx) {
            await boot(page, ctx);
            await openNewSession(page);
            return shootDialog(page, ctx);
        },
    },
    {
        name: 'new-session-narrow',
        extra: true,
        viewport: { width: 820, height: 900 },
        width: 820,
        async run(page, ctx) {
            await boot(page, ctx);
            // As it opens: ticking the worktree focuses its name box, which
            // scrolls the form, and this picture is of the top.
            await openNewSession(page, { worktree: false });
            return shootDialog(page, ctx);
        },
    },
];

module.exports = { shots };
