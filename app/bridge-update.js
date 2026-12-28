'use strict';

// Getting from the bridge that is running to the one an app update brought.
// docs/plans/28-all-in-one-installer.md, D5.
//
// app/bridge-deploy.js puts the new version beside the old and points `current` at it,
// which leaves the running bridge as it is. This is the rest:
//
//   - **Restart when nothing would be lost.** Turns in the session host carry on under the
//     new bridge. One outside it (`atRisk`) would end, so that is waited for, for as long as
//     this window is open, and picked up again at the next start. The bridge outlives the
//     window, so closing it is never what brings the new one in.
//   - **Go back when it does not start.** A version that has never answered here, and does
//     not within START_WAIT, is left for the one before it, and not tried again until an
//     update brings another or the user asks. One that has run here before is not: a disk
//     that is full today would stop the older one too.
//   - **Then tidy up.** Deleting old versions waits for a bridge to answer, because that is
//     what proves the ones left are enough.
//
// Everything that touches the outside is handed in, so test/bridge-deploy.test.js runs it
// against a stand-in for wsl.exe with a clock of its own. Only bundled mode comes here: a
// checkout is restarted by whoever changed it.

// Seconds a bridge gets to answer. A cold index of a few hundred transcripts takes one.
const START_WAIT = 40;
// How often to look whether the turns in the way have ended. A look is one request to
// 127.0.0.1.
const LOOK_MS = 60_000;
// After restart-bridge.sh itself refused, or nothing came of it, for a reason that cannot
// be seen from here.
const RETRY_MS = 5 * 60_000;
// *Restart bridge* leaves nothing on the port for a moment, and for START_WAIT and more when
// the new one does not come up. After this long nobody else is going to start one.
const GONE_MS = 60_000;
const GONE_LOOK_MS = 10_000;

class BridgeUpdate {
    /**
     * @param {object} o
     * @param {object} o.deployer   app/bridge-deploy.js
     * @param {number} o.port
     * @param {() => Promise<object|null>} o.ping    /api/health, or null when nothing answers
     * @param {(health: object) => boolean} o.serves whether that is a bridge of ours
     * @param {(line: string) => void} [o.log]
     * @param {(view: object) => void} [o.onState]
     */
    constructor(o) {
        this.o = { log: () => {}, onState: () => {}, now: () => Date.now(), setTimeout, clearTimeout, startWait: START_WAIT, ...o };
        this.appDir = null;
        this.wanted = null;       // the version `current` names
        this.active = false;      // whether to keep looking
        this.timer = null;
        this.goneAt = null;       // since when nothing has answered
        this.notBefore = 0;       // the script refused; not again until then while anything runs
        this.tidied = Promise.resolve();
        this.state = {
            waiting: null,        // { version, turns } while a new version waits for that many
            failed: null,         // the version this app carries, when it did not start here
            restarting: false,
        };
    }

    view() { return { ...this.state }; }

    _set(patch) {
        if (Object.keys(patch).every(k => JSON.stringify(patch[k]) === JSON.stringify(this.state[k]))) return;
        Object.assign(this.state, patch);
        this.o.onState(this.view());
    }

    /** What deploy() answered: where versions are, which one to start, and one that is not to be. */
    target({ appDir, version, failed = null }) {
        this.appDir = appDir;
        this.wanted = version;
        this._set({ failed });
    }

    /**
     * Start `current` in place of whatever has the port, or on an empty one, and go back to
     * the version before when it is new here and does not answer.
     *
     * { ok, health }, `ok` being that a bridge of ours answers now, whichever version. Or
     * { ok: false, waiting, health, error }, where `waiting` means a turn was in the way and
     * nothing was touched.
     */
    async restart(onStatus = () => {}) {
        this._set({ restarting: true });
        try {
            return await this._restart(onStatus);
        } finally {
            this._set({ restarting: false });
        }
    }

    async _restart(onStatus) {
        const { deployer, port, ping, serves, log, startWait } = this.o;
        const attempt = () => deployer.restart(`${this.appDir}/current`, port, { wait: startWait })
            .catch((err) => ({ ok: false, waiting: false, error: err.message }));

        const first = await attempt();
        let health = await ping();
        if (first.waiting) return { ok: false, waiting: true, health, error: first.error };
        if (health) {
            if (!serves(health)) return { ok: false, waiting: false, health, error: first.error || 'Something else took the port first.' };
            this._tidy(health.bundleVersion);
            return { ok: true, health };
        }

        const failed = this.wanted;
        log(`bridge ${failed} did not start: ${first.error || 'it stopped again at once'}`);
        const back = await deployer.goBack(this.appDir, failed).catch((err) => { log(err.message); return null; });
        if (!back) return { ok: false, waiting: false, health: null, error: first.error };
        onStatus(`The bridge in ${failed} did not start. Going back to ${back}…`);
        this.wanted = back;
        const second = await attempt();
        health = await ping();
        if (!health || !serves(health)) {
            // Then it is not the version's fault, and nothing is held against it: the next
            // start tries the new one again.
            return { ok: false, waiting: false, health,
                error: `${first.error}\n\nThe one before it, ${back}, did not start either.\n${second.error || ''}`.trim() };
        }
        log(`went back to bridge ${back}`);
        this._set({ failed });
        this._tidy(health.bundleVersion, failed);
        await this.tidied;
        return { ok: true, health };
    }

    /** `version` is answering. Not waited for by a start, which has a window to fill. */
    _tidy(version, failed = '') {
        if (!version || !this.appDir) return;
        this.tidied = this.tidied.then(() => this.o.deployer.settle(this.appDir, version, { failed })).then(
            (gone) => { if (gone.length) this.o.log(`deleted bridge ${gone.join(', ')}`); },
            (err) => this.o.log(err.message));
    }

    /** A bridge of ours is on the port and is the one wanted. */
    adopted(health) {
        if (!this.appDir) this.appDir = health.root.replace(/\/+[^/]+\/*$/, '');
        this._tidy(health.bundleVersion);
    }

    /**
     * A bridge of ours is on the port, and may not be the version `current` names. Restart onto
     * that now if nothing is in the way, and keep looking if something is. The bridge to use
     * meanwhile: { health, error }, `health` null when there is none.
     */
    async catchUp(onStatus = () => {}) {
        this.stop();
        this.active = true;
        this.notBefore = 0;
        this.goneAt = -Infinity;
        return this._look(onStatus);
    }

    /** Stop looking. The bridge on the port stays as it is. */
    stop() {
        this.active = false;
        this.o.clearTimeout(this.timer);
        this.timer = null;
        this._set({ waiting: null });
    }

    _again(ms) {
        if (!this.active) return;
        this.timer = this.o.setTimeout(() => this._look(() => {})
            .catch((err) => { this.o.log(err.message); this._again(RETRY_MS); }), ms);
        if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
    }

    async _look(onStatus) {
        const { ping, serves, now, log } = this.o;
        const health = await ping();
        if (!this.active) return { health };

        if (!health) {
            if (this.goneAt === null) this.goneAt = now();
            if (now() - this.goneAt < GONE_MS) { this._again(GONE_LOOK_MS); return { health }; }
        } else {
            this.goneAt = null;
            if (!serves(health)) { this.stop(); return { health }; }   // somebody else's now
            if (health.bundleVersion === this.wanted) { this.stop(); this._tidy(health.bundleVersion); return { health }; }
            const turns = health.atRisk ?? health.busy ?? 0;
            if (turns > 0 || (health.busy > 0 && now() < this.notBefore)) {
                this._set({ waiting: { version: this.wanted, turns: turns || health.busy } });
                this._again(LOOK_MS);
                return { health };
            }
            onStatus(`Updating the bridge to ${this.wanted}…`);
        }

        const r = await this.restart(onStatus);
        if (r.waiting) {
            this.notBefore = now() + RETRY_MS;
            this._set({ waiting: { version: this.wanted, turns: (r.health && r.health.busy) || 1 } });
            this._again(LOOK_MS);
            return { health: r.health || health };
        }
        if (r.ok && r.health.bundleVersion === this.wanted) {
            this.stop();
            return { health: r.health };
        }
        // The old one would not stop, or nothing starts at all.
        const error = r.error || `The bridge on the port is still ${r.health && r.health.bundleVersion}.`;
        log(`bridge ${this.wanted} is not running yet: ${error}`);
        this._set({ waiting: { version: this.wanted, turns: 0 } });
        this._again(RETRY_MS);
        return { health: r.health, error };
    }
}

module.exports = { BridgeUpdate, START_WAIT, LOOK_MS, RETRY_MS, GONE_MS, GONE_LOOK_MS };
