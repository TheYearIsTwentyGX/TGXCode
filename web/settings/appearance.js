// Settings → Appearance: the theme picker, `appearance.theme` in
// bridge/prefs.js, and the layout picker beside it, `appearance.layout`.
//
// A row type of its own (`themes`) inside an ordinary `rows` group rather than
// a `card`, so the group keeps what every other group has for free — the User
// scope lock, Clear, "from default" — and the next appearance setting is one
// more row beside it.
//
// Each card is drawn in its own theme's colours, not the window's: the card
// carries `data-swatch="<id>"`, and every colour block in web/css/base.css
// answers to that as well as to `:root[data-theme]`. So the strip and dots are
// plain `var(--bg)`, `var(--blue)` and the rest, and a new theme needs no code
// here beyond its line in THEMES.

import { html } from '../vendor/preact.js';

// Every id bridge/prefs.js accepts, in its order, with what the card says.
export const THEMES = [
    { id: 'graphite', name: 'Graphite', blurb: 'The dark default: tonal surfaces and a soft blue accent.' },
    { id: 'paper', name: 'Paper', blurb: 'Light. White cards on warm off-white, with shadows doing the lifting.' },
    { id: 'midnight', name: 'Midnight', blurb: 'True black for OLED screens, with a teal accent.' },
    { id: 'ember', name: 'Ember', blurb: 'Warm browns and an amber accent, for late evenings.' },
    { id: 'contrast', name: 'High contrast', blurb: 'Black and white, with an outline on every surface.' },
];

// Which ids this checkout's stylesheet has a block for. The bridge accepts all
// five so that a settings file outlives a build that lacks one, but a card for
// a theme with no block would show Graphite's colours under another name — so
// it is not drawn. Asked of the stylesheet itself (a probe's `--theme-id`)
// rather than kept as a list here, which would be one more thing to forget
// when a block is added. Once per page: stylesheets do not change under it.
let present = null;
function presentThemes() {
    if (present) return present;
    const probe = document.createElement('div');
    probe.hidden = true;
    document.body.append(probe);
    present = new Set();
    for (const t of THEMES) {
        probe.dataset.swatch = t.id;
        if (getComputedStyle(probe).getPropertyValue('--theme-id').trim() === t.id) present.add(t.id);
    }
    probe.remove();
    // Graphite is :root, so it is always there even if the probe ran before
    // the stylesheet did.
    present.add('graphite');
    return present;
}

/** The `themes` control: one radio card per theme this build can draw. */
export function themePicker(value, disabled, save) {
    const have = presentThemes();
    const known = THEMES.find(t => t.id === value);
    // A saved theme this build has no block for is worn as Graphite, so that
    // is the card that reads as chosen, with a line saying why.
    const shown = known && have.has(value) ? value : 'graphite';
    const missing = known && !have.has(value) ? known.name : null;
    return html`<div class="theme-pick">
        <div class="theme-cards" role="radiogroup" aria-label="Theme">
            ${THEMES.filter(t => have.has(t.id)).map(t => html`<label key=${t.id}
                class="theme-card" data-swatch=${t.id}>
                <input class="sr-only" type="radio" name="set-appearance-theme" value=${t.id}
                    checked=${t.id === shown} disabled=${disabled}
                    onChange=${() => save(t.id)} />
                <span class="theme-strip" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
                <span class="theme-dots" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>
                <span class="theme-name">${t.name}</span>
                <span class="theme-blurb">${t.blurb}</span>
            </label>`)}
        </div>
        ${missing ? html`<div class="settings-row-note">${
            `${missing} is not in this version of TGXCode, so the window is wearing Graphite.`}</div>` : null}
    </div>`;
}

// The two arrangements `appearance.layout` accepts (bridge/prefs.js), in its
// order. The cards wear the window's own colours — a layout is not a palette —
// and draw a sketch of where things go instead of a colour strip.
export const LAYOUTS = [
    // `classic` is the stored value from before the cards; the name kept so
    // every saved settings file still means the default.
    { id: 'classic', name: 'Cards',
        blurb: 'Every section a card; Changes, Reviews, Suggested, Terminal and Preview open beside the conversation.' },
    { id: 'activity', name: 'Activity bar',
        blurb: 'Views in a column down the left; a breadcrumb strip and a side panel for Changes, Terminal and Preview.' },
];

/** The `layouts` control: one radio card per layout. */
export function layoutPicker(value, disabled, save) {
    const shown = LAYOUTS.some(l => l.id === value) ? value : 'classic';
    return html`<div class="theme-cards layout-cards" role="radiogroup" aria-label="Layout">
        ${LAYOUTS.map(l => html`<label key=${l.id} class="theme-card layout-card">
            <input class="sr-only" type="radio" name="set-appearance-layout" value=${l.id}
                checked=${l.id === shown} disabled=${disabled}
                onChange=${() => save(l.id)} />
            <span class=${`layout-sketch ${l.id}`} aria-hidden="true"><i></i><i></i><i></i><i></i></span>
            <span class="theme-name">${l.name}</span>
            <span class="theme-blurb">${l.blurb}</span>
        </label>`)}
    </div>`;
}
