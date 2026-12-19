import * as Common from './common.mjs';
import * as Sauce from '../../shared/sauce/index.mjs';
import * as SC from '../deps/src/saucecharts/index.mjs';

Common.enableSentry();

const q = new URLSearchParams(window.location.search);
const H = Sauce.locale.human;
const ident = q.get('id') || q.get('athleteId') || 'self';
let gettingAthlete;
let gettingTemplate;
let gettingWorldList;
let gettingGameConnectionStatus;
let pendingInitNationFlags;


export function init() {
    gettingAthlete = Common.rpc.getAthlete(ident, {refresh: true});
    gettingTemplate = Sauce.template.getTemplate('templates/profile.html.tpl');
    gettingWorldList = Common.getWorldList();
    gettingGameConnectionStatus = Common.rpc.getGameConnectionStatus();
    pendingInitNationFlags = Common.initNationFlags();
    addEventListener('DOMContentLoaded', main);
}


export async function main() {
    Common.initInteractionListeners();
    const athlete = await gettingAthlete;
    if (athlete) {
        document.title = `${athlete.sanitizedFullname} - Sauce for Zwift™`;
        console.info("Athlete:", athlete);
    }
    const tpl = await gettingTemplate;
    const gcs = await gettingGameConnectionStatus;
    const {nations, flags} = await pendingInitNationFlags;
    const debug = window.location.search.includes('debug');
    const tplData = {
        debug,
        athleteId: athlete?.id || ident,
        athlete,
        gameConnection: !!gcs?.connected,
        nations,
        flags,
        common: Common,
        worldList: await gettingWorldList,
    };
    const mainEl = document.querySelector('body > main');
    await render(mainEl, tpl, tplData);
}


function handleInlineEdit(el, {athleteId, athlete}, rerender) {
    const key = el.dataset.key;
    const type = el.dataset.type;
    const input = document.createElement('input');
    const convFactor = Number(el.dataset.convFactor);
    input.type = type;
    const value = athlete[key];
    input.value = (type === 'number' && convFactor) ?
        Number((value / convFactor).toFixed(6)) :
        value;
    input.classList.add('hide-spinner');
    el.replaceChildren(input);
    let done;
    input.focus();
    document.addEventListener('keydown', async ev => {
        if (done) {
            return;
        }
        if (ev.key === 'Enter') {
            done = true;
            let v;
            if (type === 'number') {
                v = Number(input.value);
                if (isNaN(v)) {
                    window.alert('Invalid number');
                    return;
                }
                if (convFactor) {
                    v *= convFactor;
                }
            } else {
                throw new TypeError("unimplemented");
            }
            await Common.rpc.updateAthlete(athleteId, {[key]: v});
            athlete[key] = v;
            rerender();
        } else if (ev.key === 'Escape') {
            done = true;
            rerender();
        }
    });
}


export async function render(el, tpl, tplData) {
    let lastUpdate = 0;
    const athleteId = tplData.athleteId;
    if (el._profileCleanup) {
        el._profileCleanup();
    }
    el._profileCleanup = null;
    el._profileListeners = [];
    const rerender = async () => el.replaceChildren(...(await tpl(tplData)).children);
    el._profileListeners.push([el, 'click', async ev => {
        const a = ev.target.closest('header a[data-action]');
        if (!a) {
            const editable = ev.target.closest('.inline-edit');
            if (editable) {
                handleInlineEdit(editable, tplData, rerender);
            }
            return;
        }
        ev.preventDefault();
        try {
            if (a.dataset.action === 'toggleMuted') {
                tplData.athlete.muted = !tplData.athlete.muted;
                await Common.rpc.updateAthlete(athleteId, {muted: tplData.athlete.muted});
            } else if (a.dataset.action === 'toggleMarked') {
                tplData.athlete.marked = !tplData.athlete.marked;
                await Common.rpc.updateAthlete(athleteId, {marked: tplData.athlete.marked});
            } else if (a.dataset.action === 'watch') {
                await Common.rpc.watch(athleteId);
                return;
            } else if (a.dataset.action === 'follow') {
                tplData.athlete = await Common.rpc.setFollowing(athleteId);
            } else if (a.dataset.action === 'unfollow') {
                tplData.athlete = await Common.rpc.setNotFollowing(athleteId);
            } else if (a.dataset.action === 'remove-follower') {
                if (window.confirm("Remove yourself from this persons followers list?")) {
                    tplData.athlete = await Common.rpc.removeFollower(athleteId);
                }
            } else if (a.dataset.action === 'rideon') {
                await Common.rpc.giveRideon(athleteId);
                tplData.rideonSent = true;
            } else if (a.dataset.action === 'close') {
                await Common.rpc.closeOwnWindow();
            } else {
                window.alert("Invalid command: " + a.dataset.action);
            }
        } catch(e) {
            window.alert(e.message);
        }
        await rerender();
    }]);
    let rsSparkline;
    let rsEl;
    el._profileListeners.push([el, 'click', ev => {
        const badgeEl = ev.target.closest('.racing-score-avatar-badge');
        if (!badgeEl || !tplData.athlete?.racingScoreIncompleteHistory?.length) {
            return;
        }
        ev.stopPropagation();
        rsEl = badgeEl.closest('.racing-score-holder');
        rsEl.classList.toggle('active');
        if (rsSparkline) {
            return;
        }
        const history = tplData.athlete.racingScoreIncompleteHistory.map(o => ({
            y: o.score,
            ts: o.ts
        }));
        if (history.length === 1) {
            history.unshift({ts: Date.now(), y: history.at(-1).y});
        }
        for (const [i, o] of history.entries()) {
            o.x = i ? history[i - 1].x + Math.min(5, Math.max(1, (o.ts - history[i - 1].ts) / 86400000)) : 0;
        }
        rsSparkline = new SC.LineChart({
            padding: [10, 10, 10, 10],
            tooltipPosition: 'below middle',
            xAxis: {disabled: true},
            yAxis: {disabled: true},
            el: rsEl.querySelector('.sparkline'),
            tooltip: {
                formatKey: ({entry}) => H.date(entry.ts),
                formatValue: ({entry}) => `${H.number(entry.y, {precision: 1})}`
            }
        });
        rsSparkline.setData(history);
    }]);
    el._profileListeners.push([document, 'click', ev => {
        if (rsEl && !ev.target.closest('.sparkline')) {
            rsEl.classList.remove('active');
        }
    }]);

    let inGame;
    function setInGame(en) {
        if (en === inGame) {
            return;
        }
        inGame = en;
        const nodes = el.querySelectorAll('.in-game-only');
        if (en) {
            nodes.forEach(x => x.removeAttribute('disabled'));
        } else {
            nodes.forEach(x => x.setAttribute('disabled', 'disabled'));
        }
    }

    let hasAthleteData;
    function setHasAthleteData(en) {
        if (en === hasAthleteData) {
            return;
        }
        hasAthleteData = en;
        const nodes = el.querySelectorAll('.has-athlete-data-only');
        if (en) {
            nodes.forEach(x => x.removeAttribute('disabled'));
        } else {
            nodes.forEach(x => x.setAttribute('disabled', 'disabled'));
        }
    }

    function updatePlayerState(state) {
        const world = tplData.worldList.find(x => x.courseId === state.courseId);
        const liveEls = Object.fromEntries(Array.from(el.querySelectorAll('.live'))
            .map(x => [x.dataset.id, x]));
        liveEls.world.textContent = world ? world.name : '-';
        liveEls.power.innerHTML = H.power(state.power, {suffix: true, html: true});
        liveEls.speed.innerHTML = H.pace(state.speed, {suffix: true, html: true, sport: state.sport});
        liveEls.hr.innerHTML = H.number(state.heartrate, {suffix: 'bpm', html: true});
        liveEls.rideons.textContent = H.number(state.rideons);
        liveEls.kj.innerHTML = H.number(state.kj, {suffix: 'kJ', html: true});
    }

    async function getMostRecentData() {
        if (!Common.isVisible()) {
            return;
        }
        lastUpdate = Date.now();
        const ad = await Common.rpc.getAthleteData(athleteId);
        let state = ad?.state;
        if (!state) {
            console.debug("Zwift API fetch of PlayerState");
            state = await Common.rpc.getPlayerState(athleteId);
        }
        setInGame(!!state);
        setHasAthleteData(!!ad);
        if (state) {
            updatePlayerState(state);
        }
    }

    for (const [node, event, handler] of el._profileListeners) {
        node.addEventListener(event, handler);
    }
    const onAthleteData = data => {
        lastUpdate = Date.now();
        setInGame(true);
        setHasAthleteData(true);
        updatePlayerState(data.state);
    };
    let cleaning = false;
    // Backup for not nearby or in game.
    const pollInterval = setInterval(async () => {
        if (Date.now() - lastUpdate < 9000) {
            return;
        }
        await getMostRecentData();
    }, 10000);

    function cleanup() {
        if (cleaning) {
            return;
        }
        cleaning = true;
        clearInterval(pollInterval);
        Common.unsubscribe(`athlete/${athleteId}`, onAthleteData);
        for (const [node, event, handler] of el._profileListeners) {
            node.removeEventListener(event, handler);
        }
        el._profileListeners.length = 0;
        el._profileCleanup = null;
    }

    el._profileCleanup = cleanup;
    await rerender();
    if (!cleaning) {
        await Common.subscribe(`athlete/${athleteId}`, onAthleteData);
        await getMostRecentData();
    }
    return cleanup;
}
