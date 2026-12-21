// The servers pill at the end of the conversation's breadcrumb (Layout A): one
// pill standing for the row of chips that used to sit under the header — the
// project's commands (#cmds, web/commands.js) and the ports this session
// started or named (#channels, web/channels.js) — with both rows in its popover.
//
// It draws none of them. Those modules render into their containers exactly as
// before, and this only reads what they drew to say how many there are and
// whether any is up, the way the bar's More button reads the buttons put in it
// (paintBarMore in web/settings/toolbar.js). So a chip keeps its listeners, its
// armed-to-stop state and its tooltip wherever the popover is.
//
// The one thing that should not wait for a click is an agent driving the
// preview off screen: the pill says so itself and pulses blue.

import { dom } from './dom.js';
import { isUp, present } from './motion.js';

const isPreview = (n) => n.classList.contains('pv-agent-chip') || n.classList.contains('pv-pages-chip');

function paint() {
    const cmds = [...dom.cmds.querySelectorAll(':scope > .cmd-btn')];
    const chans = [...dom.channels.querySelectorAll(':scope > .channel')].filter(n => !isPreview(n));
    const pages = dom.channels.querySelector(':scope > .pv-pages-chip');
    const agent = !!dom.channels.querySelector(':scope > .pv-agent-chip');
    const note = !!dom.channels.querySelector(':scope > .chan-note');

    const servers = cmds.length + chans.length;
    const up = cmds.filter(n => n.classList.contains('on')).length
        + chans.filter(n => n.dataset.live === 'true').length;
    const any = servers > 0 || !!pages || agent || note;
    dom.srvWrap.hidden = !any;
    if (!any) { if (!dom.srvMenu.hidden) show(false); return; }

    dom.srvLabel.textContent = agent ? 'Agent in preview'
        : servers ? `${servers} server${servers === 1 ? '' : 's'}`
        : pages ? 'Preview' : 'Servers';
    dom.srvPill.dataset.state = agent ? 'agent' : up ? 'up' : 'idle';
    dom.srvPill.title = [
        servers ? `${up} of ${servers} running` : '',
        pages ? 'Pages open in the preview' : '',
        dom.cmds.title || '',
    ].filter(Boolean).join('\n') || 'Servers';
    dom.srvPill.classList.toggle('has-problems', dom.cmds.classList.contains('has-problems'));
}

export function showServers(on) {
    if (on && dom.srvWrap.hidden) return;
    if (on === isUp(dom.srvMenu)) return;
    present(dom.srvMenu, on, { as: 'menu' });
    dom.srvPill.setAttribute('aria-expanded', String(on));
}

const show = showServers;

export function wireServers() {
    const watch = { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['class', 'data-live', 'title'] };
    const mo = new MutationObserver(paint);
    mo.observe(dom.cmds, watch);
    mo.observe(dom.channels, watch);
    paint();

    dom.srvPill.addEventListener('click', (e) => {
        e.stopPropagation();
        show(!isUp(dom.srvMenu));
    });
    document.addEventListener('click', (e) => {
        if (!dom.srvMenu.hidden && !e.target.closest('.srv-wrap')) show(false);
    });
    dom.srvWrap.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || dom.srvMenu.hidden) return;
        e.stopPropagation();
        show(false);
        dom.srvPill.focus();
    });
}
