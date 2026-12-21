// The way back to a preview page: the chips a conversation shows for it.
//
// A dev server's page was always reachable again from its session's port strip.
// A site — a link opened from chat, or a page an agent opened with
// open_in_preview — was not: leave the preview and it was out of reach until its
// keep-alive dropped it, even with an agent still working in it. So there is one
// list of every page the pane holds (web/preview-pages.js builds it), which the
// preview draws as a tab strip once it holds two. The conversation header's port
// strip and the palette bring the pane up on it. And while an agent is on a page
// you are not looking at, the conversation says so, with a button that brings
// it back.
//
// This imports app.js, which imports it back — safe for the reason
// web/channels.js gives: nothing here reads an app.js binding at load.

import { el } from './dom.js';
import { state } from './state.js';
import { previewPane, showPreview, showPreviewPage } from './app.js';
import { agentAway } from './preview-pages.js';

/**
 * The chips this conversation's port strip starts with: the agent's page when
 * it is off screen, and the list of pages when there is one.
 */
export function previewChips() {
    const rows = previewPane.rows();
    if (!rows.length) return [];
    const away = agentAway(rows, {
        sessionId: state.current ? state.current.sessionId : null,
        onScreenKey: previewPane.onScreenKey(),
    });
    const chips = away.map(row => el('div', { class: 'channel pv-agent-chip', 'data-live': 'true' },
        el('button', {
            class: 'chan-open', type: 'button',
            title: `An agent is controlling ${row.url} in the preview. Show it.`,
            onclick: () => showPreviewPage(row.key),
        },
            el('span', { class: 'led' }),
            el('span', { class: 'name' }, 'Agent is using the preview: ', el('strong', {}, row.host)),
            el('span', { class: 'go' }, 'Show'))));
    const pages = el('button', {
        class: 'chan-open', type: 'button',
        title: 'Every page open in the preview — they are the tabs along its top',
        onclick: () => { showPreview(true); requestAnimationFrame(() => previewPane.focusTab()); },
    },
        el('span', { class: 'name' }, 'Preview'),
        el('span', { class: 'go' }, rows.length === 1 ? '1 page' : `${rows.length} pages`));
    chips.push(el('div', { class: 'channel pv-pages-chip' }, pages));
    return chips;
}
