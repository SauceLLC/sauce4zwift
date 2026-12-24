import * as Sauce from '../../shared/sauce/index.mjs';
import * as Common from './common.mjs';
import * as Echarts from '../deps/src/echarts.mjs';
import * as Theme from './echarts-sauce-theme.mjs';
import * as Charts from './charts.mjs'; // XXX
import {SauceZwiftMap, MapEntity, latlngToPosition} from './map.mjs';
import * as Color from './color.mjs';
import * as Fields from './fields.mjs';
import * as SC from '../deps/src/saucecharts/index.mjs';

Common.enableSentry();
Echarts.registerTheme('sauce', Theme.getTheme('dynamic', {fg: 'intrinsic-inverted', bg: 'intrinsic'}));
Common.settingsStore.setDefault({
    preferWkg: false,
    peakEffortSource: 'power',
    reverseLapsAndSegments: true,
});

const H = Sauce.locale.human;
const settings = Common.settingsStore.get();
const q = new URLSearchParams(window.location.search);
const athleteIdent = q.get('id') || 'self';
const refreshInterval = Number(q.get('refresh') || 2) * 2000;


const highlightLineColor = '#2885ffcc';
const minVAMTime = 60;
const chartLeftPad = 50;

const pathSimplifyCM = 300;

const lapSlices = [];
const segmentSlices = [];
const eventSlices = [];
const streams = {
    active: [],
    altitude: [],
    cadence: [],
    distance: [],
    draft: [],
    hr: [],
    power: [],
    speed: [],
    time: [],
    wbal: [],
    positions: [],  // computed from latlng
    course: [],  // computed
};

const coursePartitions = [];
const streamPartitions = [];
const eventSubgroups = new Map();
const segmentInfos = new Map();
const rolls = {power: new Sauce.power.RollingPower(null, {idealGap: 1, maxGap: 15})};
const mapHistPaths = [];
const mapHighlightPaths = [];
let mapCourseId;
let zwiftMap;
let elevationChart;
let streamStackCharts;
let powerZonesChart;
let packTimeChart;
let templates;
let athleteData;
let athlete;
let sport;
let powerZones;
let worldList;
let nationFlags;
let selStart;
let selEnd;
let autoCenterMap = true;
let selectionSource;
let selectionEntry;
let segmentResults;
let segmentResultsType;


function hasSelection() {
    return Number.isFinite(selStart) && Number.isFinite(selEnd) && selStart < selEnd;
}


function resetData() {
    lapSlices.length = 0;
    lapSlices._offt = null;
    streamPartitions.length = 0;
    segmentSlices.length = 0;
    segmentSlices._offt = null;
    eventSlices.length = 0;
    eventSlices._offt = null;
    eventSubgroups.clear();
    for (const x of Object.values(streams)) {
        x.length = 0;
    }
    rolls.power = new Sauce.power.RollingPower(null, {idealGap: 1, maxGap: 15});
    autoCenterMap = true;
    sport = selStart = selEnd = selectionSource = selectionEntry = undefined;
}


function formatPreferredPower(x, options) {
    if (settings.preferWkg && athleteData?.athlete?.weight) {
        return H.wkg(x ? x / athleteData.athlete.weight : null,
                     {suffix: true, html: true, ...options});
    } else {
        return H.power(x, {suffix: true, html: true, ...options});
    }
}


const peakFormatters = {
    power: formatPreferredPower,
    np: formatPreferredPower,
    speed: x => H.pace(x, {suffix: true, html: true, sport}),
    hr: x => H.number(x, {suffix: 'bpm', html: true}),
    draft: x => H.power(x, {suffix: true, html: true}),
};

const streamSeries = [{
    ...Charts.streamFields.power,
    height: 100,
}, {
    ...Charts.streamFields.hr,
    height: 60,
}, {
    ...Charts.streamFields.speed,
    height: 45,
}, {
    ...Charts.streamFields.cadence,
    height: 45,
}, {
    ...Charts.streamFields.wbal,
    height: 45,
}, {
    ...Charts.streamFields.draft,
    height: 45,
}];


let templateIds = 0;
async function getTemplates(basenames) {
    return Object.fromEntries(await Promise.all(basenames.map(async k => {
        let file;
        if (k.startsWith('/')) {
            k = k.substr(1);
            file = `${k}.html.tpl`;
        } else {
            file = `analysis/${k}.html.tpl`;
        }
        const tpl = await Sauce.template.getTemplate(`templates/${file}`);
        tpl.id = templateIds++;
        // camelCase conv keys-with_snakecase--chars
        return [k.replace(/[-_/]+(.)/g, (_, x) => x.toUpperCase()), tpl];
    })));
}


function renderSurgicalTemplate(selector, tpl, attrs, options) {
    return Common.renderSurgicalTemplate(selector, tpl, {
        settings,
        templates,
        common: Common,
        athlete,
        athleteData,
        fields: Fields,
        ...attrs,
    }, options);
}


function getSelectionStats() {
    if (!athleteData) {
        return;
    }
    let powerRoll = rolls.power;
    let leadInKj = 0;
    if (Number.isFinite(selStart)) {
        if (selStart === selEnd) {
            return;
        }
        const start = streams.time[selStart];
        const end = streams.time[selEnd];
        powerRoll = powerRoll.slice(start, end);
        if (start) {
            const prePowerRoll = rolls.power.slice(0, start);
            leadInKj = prePowerRoll.joules() / 1000;
        }
    }
    const activeTime = powerRoll.active();
    const elapsedTime = powerRoll.elapsed();
    const powerAvg = powerRoll.avg({active: true});
    const np = powerRoll.np({force: activeTime >= 300});
    const rank = athlete?.weight ?
        Sauce.power.rank(activeTime, powerAvg, np, athlete.weight, athlete.gender) :
        null;
    const start = streams.time.indexOf(powerRoll.firstTime({noPad: true}));
    const end = streams.time.indexOf(powerRoll.lastTime({noPad: true})) + 1;
    const distStream = streams.distance.slice(start, end);
    const altStream = streams.altitude.slice(start, end);
    const hrStream = streams.hr.slice(start, end);
    const hrStreamFiltered = hrStream.filter(x => x && x > 10);
    const cadenceStreamFiltered = streams.cadence.slice(start, end).filter(x => x);
    const wbalStream = streams.wbal.slice(start, end);
    const draftStream = streams.draft.slice(start, end);
    const speedStream = streams.speed.slice(start, end);
    const distance = distStream[distStream.length - 1] - distStream[0];
    const {gain, loss} = Sauce.geo.altitudeChanges(altStream);
    const r = {
        activeTime,
        elapsedTime,
        athlete,
        sport,
        env: {
            distance,
            speed: distance / 1000 * (3600 / activeTime),
        },
        power: {
            avg: powerAvg,
            avgElapsed: powerRoll.avg({active: false}),
            max: Sauce.data.max(powerRoll.values()),
            np,
            kj: powerRoll.joules() / 1000,
            leadInKj,
            tss: athlete.ftp ?
                Sauce.power.calcTSS(np > powerAvg ? np : powerAvg, activeTime, athlete.ftp) :
                null,
            intensity: athlete.ftp ? (np || powerAvg) / athlete.ftp : null,
            rank,
        },
        el: {
            gain,
            loss,
            grade: (altStream[altStream.length - 1] - altStream[0]) / distance,
            vam: elapsedTime >= minVAMTime ? (gain / elapsedTime) * 3600 : 0,
        },
        hr: hrStreamFiltered.length ? {
            avg: Sauce.data.avg(hrStreamFiltered),
            max: Sauce.data.max(hrStreamFiltered),
        } : null,
        speed: speedStream.length ? {
            avg: (distance / activeTime) * 3.6,
            max: Sauce.data.max(speedStream),
        } : null,
        cadence: cadenceStreamFiltered.length ? {
            avg: Sauce.data.avg(cadenceStreamFiltered),
            max: Sauce.data.max(cadenceStreamFiltered),
        } : null,
        wbal: wbalStream.length ? {
            avg: Sauce.data.avg(wbalStream),
            min: Sauce.data.min(wbalStream),
        } : null,
        draft: draftStream.length ? {
            avg: Sauce.data.avg(draftStream),
            max: Sauce.data.max(draftStream),
        } : null,
    };
    if (r.hr && r.hr.avg > 20) {
        r.hr.pwhr = Sauce.power.calcPwHrDecouplingFromRoll(powerRoll, hrStream);
        if (athlete.maxHeartRate != null && athlete.maxHeartRate > 100) {
            const ltHR = athlete.maxHeartRate * 0.85;
            const restingHR = athlete.ftp ? Sauce.perf.estimateRestingHR(athlete.ftp) : 60;
            r.hr.tTss = Sauce.perf.tTSS(
                hrStream,
                streams.time.slice(start, end),
                streams.active.slice(start, end),
                ltHR,
                restingHR,
                athlete.maxHeartRate,
                athlete.gender
            );
        }
    }
    return r;
}


let selStatsState = {active: Promise.resolve()};
let streamStatsEls;
function schedUpdateSelectionStats() {
    if (!streamStatsEls) {
        streamStatsEls = new Map(Array.from(document.querySelectorAll(`.stream-stats .stat[data-id]`))
            .map(x => [x.dataset.id, x]));
    }
    const state = {};
    const run = async () => {
        if (state !== selStatsState) {
            return;  // superseeded
        }
        const stats = getSelectionStats();
        const doRender = await renderSurgicalTemplate('.selection-stats', templates.selectionStats,
                                                      {selectionStats: stats}, {prepareRender: true});
        await new Promise(resolve => {
            requestAnimationFrame(() => {
                resolve();
                doRender();
                Common.softInnerHTML(streamStatsEls.get('power'), `
                    Avg: ${H.power(stats?.power?.avg)}<br/>
                    Max: ${H.power(stats?.power?.max)}<br/>
                    <abbr class="unit">watts</abbr>`);
                Common.softInnerHTML(streamStatsEls.get('hr'), `
                    Avg: ${H.number(stats?.hr?.avg)}<br/>
                    Max: ${H.number(stats?.hr?.max)}<br/>
                    <abbr class="unit">bpm</abbr>`);
                Common.softInnerHTML(streamStatsEls.get('speed'), `
                    Avg: ${H.pace(stats?.speed?.avg, {fixed: true, precision: 1})}<br/>
                    Max: ${H.pace(stats?.speed?.max, {fixed: true, precision: 1})}<br/>
                    <abbr class="unit">${H.pace(1, {suffixOnly: true})}</abbr>`);
                Common.softInnerHTML(streamStatsEls.get('cadence'), `
                    Avg: ${H.number(stats?.cadence?.avg)}<br/>
                    Max: ${H.number(stats?.cadence?.max)}<br/>
                    <abbr class="unit">rpm</abbr>`);
                Common.softInnerHTML(streamStatsEls.get('wbal'), `
                    Avg: ${H.number(stats?.wbal?.avg / 1000, {fixed: true, precision: 1})}<br/>
                    Min: ${H.number(stats?.wbal?.min / 1000, {fixed: true, precision: 1})}<br/>
                    <abbr class="unit">kj</abbr>`);
                Common.softInnerHTML(streamStatsEls.get('draft'), `
                    Avg: ${H.power(stats?.draft?.avg)}<br/>
                    Max: ${H.power(stats?.draft?.max)}<br/>
                    <abbr class="unit">watt savings</abbr>`);
            });
        });
    };
    const ready = selStatsState.active;
    selStatsState = state;
    state.active = ready.finally(run);
}


async function exportFITActivity(name) {
    const fitData = await Common.rpc.exportFIT(athleteIdent);
    const f = new File([new Uint8Array(fitData)], `${name}.fit`, {type: 'application/binary'});
    const l = document.createElement('a');
    l.download = f.name;
    l.style.display = 'none';
    l.href = URL.createObjectURL(f);
    try {
        document.body.appendChild(l);
        l.click();
    } finally {
        URL.revokeObjectURL(l.href);
        l.remove();
    }
}


function createElevationChart(el) {
    const ttHeader = makeHtmlToFragConverter();
    const ttValue = makeHtmlToFragConverter();
    const chart = new SC.LineChart({
        el,
        color: '#a86',
        hidePoints: true,
        disableAnimation: true,
        padding: [0, 0, 0, 0],
        tooltip: {
            linger: 0,
            formatHeader: ({index}) =>
                ttHeader(`Dist: <b>${H.distance(streams.distance[index], {suffix: true, html: true})}</b>`),
            format: ({entry, index}) => {
                const grade = (streams.altitude[index] - streams.altitude[index - 1]) /
                    (streams.distance[index] - streams.distance[index - 1]);
                return ttValue(`
                    <div class="sc-tooltip-entry">
                        <key>Elevation</key>
                        <value>${H.elevation(entry.y, {suffix: true, html: true})}</value>
                    </div>
                    <div class="sc-tooltip-entry">
                        <key>Grade</key>
                        <value>${H.number(grade * 100, {suffix: '%', fixed: true,
                                                        precision: 1, html: true})}</value>
                    </div>
                `);
            },
        },
        xAxis: {
            tickLength: 10,
            padding: 18,
            format: ({value}) => H.distance(value, {suffix: true}),
        },
        yAxis: {
            disabled: true,
        },
        brush: {
            zoomType: null,
        },
    });
    chart.updateData = () => {
        const data = streams.altitude.map((x, i) => [streams.distance[i], x]);
        chart.yMax = Math.max(100, Sauce.data.max(data.map(x => x[1])) + 100);
        chart.yMin = Math.min(0, Sauce.data.min(data.map(x => x[1])) - 100);
        chart.setData(data);
    };
    return chart;
}


function makeHtmlToFragConverter() {
    // SauceCharts takes either text or a dom element/frag.  It's able
    // to make various paint optimzations if we re-use the el/frag.
    const frag = document.createDocumentFragment();
    const el = document.createElement('div');
    return html => {
        el.innerHTML = html;
        frag.replaceChildren.apply(frag, el.childNodes);
        return frag;
    };
}


function createStreamStackCharts(el) {
    const topPad = 30;
    const seriesPad = 6;
    const bottomPad = 2;

    const powerZoneColors = new Map(Object.entries(Common.getPowerZoneColors(powerZones)).map(([k, v]) => {
        const color = SC.color.parse(v);
        return [k, {
            type: 'linear',
            colors: [color.adjustLight(0.2), color]
        }];
    }));
    const charts = [];
    const ttHeader = makeHtmlToFragConverter();
    let topOfft = 0;
    for (const [i, series] of streamSeries.entries()) {
        const first = i === 0;
        const last = i === streamSeries.length - 1;
        const title = typeof series.name === 'function' ? series.name() : series.name;
        const ttValue = makeHtmlToFragConverter();
        const axisLabelValue = SC.createSVG({name: 'tspan'});
        const axisLabelUnits = SC.createSVG({
            name: 'tspan',
            attrs: {dy: '1.31em'},
            style: {
                "font-size": '0.70em',
            }
        });
        const axisLabelFrag = document.createDocumentFragment();
        const chart = new SC.LineChart({
            el: first ? el : undefined,
            parent: charts[0],
            title,
            color: series.color,
            height: series.height,
            padding: [
                topPad + seriesPad + topOfft,
                0,
                last ? bottomPad : 0,
                chartLeftPad
            ],
            disableAnimation: true,
            hidePoints: true,
            tooltip: {
                linger: 0,
                formatHeader: i === 0 ?
                    ({index}) => ttHeader(`Time: <b>${H.timer(streams.time[index],
                                                              {long: true, html: true})}</b>`) :
                    undefined,
                formatKey: ({value}) => title,
                formatValue: ({value}) => ttValue(series.fmt(value, {html: true})),
            },
            xAxis: {
                disabled: !first,
                showFirst: true,
                position: 'top',
                ticks: !first ? 0 : undefined,
                format: ({value}) => H.timer(value / 1000)
            },
            yAxis: {
                ticks: 1,
                rotate: -30,
                format: ({value}) => {
                    axisLabelUnits.setAttribute('x', (chartLeftPad - 6) * chart.devicePixelRatio);
                    axisLabelValue.textContent = series.fmt(value, {precision: 0, suffix: false});
                    axisLabelUnits.textContent = series.fmt(value, {suffixOnly: true});
                    axisLabelFrag.replaceChildren(axisLabelValue, axisLabelUnits);
                    return axisLabelFrag;
                }
            },
            brush: {
                shared: true,
            },
        });

        const powerSegments = [];
        const wbalSegment = {x: 0, y: 0, color: '#f00e'};
        chart.updateData = () => {
            const data = streams[series.id].map((x, i) => [streams.time[i] * 1000, x]);
            if (!data.length) {
                chart.reset();
                return;
            }
            if (series.domain[0] != null) {
                chart.yMin = Math.min(series.domain[0], Sauce.data.min(data.map(x => x[1])));
            }
            if (series.domain[1] != null) {
                chart.yMax = Math.max(series.domain[1], Sauce.data.max(data.map(x => x[1])));
            }
            const baseSegments = [];
            if (series.id === 'wbal') {
                baseSegments.push(wbalSegment);
            }
            if (series.id === 'power' && powerZones && athlete.ftp) {
                const normZones = powerZones.filter(x => !x.overlap);
                // NOTE: A little extra work goes into reusing the powerSegments objects which
                // allows sauce charts to reuse elements and improve performance.
                let segCount = 0;
                let zone;
                for (let i = 0; i < data.length; i++) {
                    const intensity = data[i][1] / athlete.ftp;
                    for (let j = 0; j < normZones.length; j++) {
                        const z = normZones[j];
                        if (intensity <= z.to || z.to == null) {
                            if (zone !== z) {
                                if (zone) {
                                    const s = powerSegments[segCount - 1];
                                    s.width = data[i][0] - s.x;
                                }
                                if (powerSegments.length <= segCount) {
                                    powerSegments.push({});
                                }
                                Object.assign(powerSegments[segCount], {
                                    color: powerZoneColors.get(z.zone),
                                    x: data[i][0]
                                });
                                zone = z;
                                segCount++;
                            }
                            break;
                        }
                    }
                }
                if (segCount) {
                    const s = powerSegments[segCount - 1];
                    s.width = data[data.length - 1][0] - s.x;
                }
                powerSegments.length = segCount;
                chart.setSegments(powerSegments.concat(baseSegments), {render: false});
            } else {
                chart.setSegments(baseSegments, {render: false});
            }
            chart.setData(data);
        };
        topOfft += series.height;
        charts.push(chart);
    }
    return charts;
}


function createTimeInPowerZonesPie(el) {
    const chart = Echarts.init(el, 'sauce', {renderer: 'svg'});
    let zones;
    let lastAthleteId;
    chart.setOption({
        tooltip: {
            className: 'ec-tooltip',
            formatter: entry => {
                if (!athlete?.ftp) {
                    return;
                }
                const zone = zones.get(entry.name);
                const pct = entry.value / entry.data.totalTime;
                const low = (athlete.ftp * zone.from) || 0;
                const high = athlete.ftp * zone.to;
                const range = (high && Number.isFinite(high)) ?
                    `${H.power(low)} - ${H.power(high, {suffix: true, html: true})}` :
                    `${H.power(low, {suffix: true, html: true})} +`;
                return `
                    ${entry.name}: <b>${range}</b><br/>
                    Time: <b>${H.timer(entry.value, {long: true, html: true})},
                        ${H.number(pct * 100, {suffix: '%', html: true})}</b><br/>
                `;
            },
        },
        series: [{
            type: 'pie',
            radius: ['30%', '86%'],
            minShowLabelAngle: 20,
            label: {
                show: true,
                position: 'inner',
            },
            emphasis: {
                itemStyle: {
                    shadowBlur: 5,
                    shadowOffsetX: 0,
                    shadowColor: 'rgba(0, 0, 0, 0.3)'
                }
            }
        }],
    });
    chart.updateData = () => {
        if (!powerZones || !athlete?.ftp || !athleteData?.timeInPowerZones) {
            return;
        }
        if (athleteData.athleteId !== lastAthleteId) {
            lastAthleteId = athleteData.athleteId;
            const normZones = powerZones.filter(x => !x.overlap);
            const zoneColors = Common.getPowerZoneColors(normZones);
            zones = new Map();
            for (const x of normZones) {
                const color = Color.parse(zoneColors[x.zone]);
                zones.set(x.zone, {
                    ...x,
                    color,
                    gradient: new Echarts.graphic.LinearGradient(0, 0, 1, 1, [
                        {offset: 0, color: color.toString({legacy: true})},
                        {offset: 1, color: color.alpha(0.6).toString({legacy: true})}
                    ]),
                });
            }
        }
        const timeInZones = athleteData.timeInPowerZones.filter(x => zones.has(x.zone));
        const total = timeInZones.reduce((agg, x) => agg + x.time, 0);
        chart.setOption({
            series: [{
                data: timeInZones.map(x => ({
                    name: x.zone,
                    value: x.time,
                    totalTime: total,
                    label: {color: zones.get(x.zone).color.l > 0.65 ? '#000b' : '#fffb'},
                    itemStyle: {color: zones.get(x.zone).gradient},
                })),
            }],
        });
    };
    new ResizeObserver(() => chart.resize()).observe(el);
    return chart;
}


function valueGradient(color, value) {
    const shadeColor = SC.color.parse(color).adjustLight(0.2).adjustSaturation(-0.2).toString({rgb:true});
    value ||= 0;
    return {
        type: 'linear',
        x: 1,
        y: 1,
        x2: 1,
        y2: 0,
        colorStops: [
            {offset: 0, color},
            {offset: value, color},
            {offset: value, color: shadeColor},
            {offset: 1, color: shadeColor},
        ]
    };
}


function createPackTimeChart(el) {
    const headerEl = el.closest('section').querySelector('header');
    const chart = Echarts.init(el, 'sauce', {renderer: 'svg'});
    let totalTime = 0;
    let powers;
    const barSeries = {
        type: 'bar',
        barCategoryGap: 10,
        stack: 'total',
    };
    chart.setOption({
        grid: {top: 1, left: 1, right: 1, bottom: 1},
        tooltip: {
            className: 'ec-tooltip',
            formatter: ({value, data, name, seriesIndex, dataIndex}) => {
                return `
                    <b>${name}:</b><br/>
                    Time: <b>${H.timer(value * totalTime, {long: true, html: true})}</b><br/>
                    Power: <b>${H.power(powers[seriesIndex], {suffix: true, html: true})}</b>
                `;
            }
        },
        xAxis: {
            show: false,
            type: 'value',
            min: 0,
            max: 1,
        },
        yAxis: {
            show: false,
            type: 'category'
        },
        series: [barSeries, barSeries, barSeries],
    });
    chart.updateData = () => {
        const data = selectionEntry?.stats || athleteData?.stats;
        if (!data) {
            return;
        }
        totalTime = data.followTime + data.soloTime + data.workTime;
        let subTitle = '';
        if (selectionSource === 'segments' || selectionSource === 'events') {
            let name = selectionSource === 'segments' ?
                selectionEntry.segment?.name || 'Segment' :
                selectionEntry.eventSubgroup?.name || 'Event';
            const max = 24;
            if (name.length > max) {
                name = `<span title="${Common.sanitizeAttr(name)}">${Common.sanitize(
                    name.substr(0, max - 1))}...</span>`;
            } else {
                name = Common.sanitize(name);
            }
            subTitle = `<br/>${name}`;
        } else if (selectionSource === 'laps') {
            subTitle = `<br/>Lap ${lapSlices.indexOf(selectionEntry) + 1}`;
        }
        Common.softInnerHTML(headerEl, `Pack Time${subTitle}`);
        powers = [
            data.followTime ? data.followKj / data.followTime * 1000 : 0,
            data.soloTime ? data.soloKj / data.soloTime * 1000 : 0,
            data.workTime ? data.workKj / data.workTime * 1000 : 0,
        ];
        const maxPower = Math.max(...powers);
        chart.setOption({
            label: {
                show: true,
                position: 'inside',
                color: '#fff',
                formatter: ({value}) => {
                    if (value > 0.25) {
                        return `${H.number(value * 100, {suffix: '%'})}`;
                    } else {
                        return '';
                    }
                },
            },
            series: [{
                itemStyle: {borderRadius: [2, 0, 0, 2]},
                data: [{
                    name: 'Following',
                    value: totalTime ? data.followTime / totalTime : 1/3,
                    itemStyle: {color: valueGradient('#65a354', maxPower ? powers[0] / maxPower : 0)},
                }],
            }, {
                data: [{
                    name: 'Solo',
                    value: totalTime ? data.soloTime / totalTime : 1/3,
                    itemStyle: {color: valueGradient('#d1c209', maxPower ? powers[1] / maxPower : 0)},
                }],
            }, {
                itemStyle: {borderRadius: [0, 2, 2, 0]},
                data: [{
                    name: 'Working',
                    value: totalTime ? data.workTime / totalTime : 1/3,
                    itemStyle: {color: valueGradient('#ca3805', maxPower ? powers[2] / maxPower: 0)},
                }],
            }],
        });
    };
    new ResizeObserver(() => chart.resize()).observe(el);
    return chart;
}


function centerMap() {
    if (!streams.positions.length) {
        zwiftMap.setCenter([0, 0]);
        zwiftMap.setZoom(0.5);
        return;
    }
    if (mapCourseId == null) {
        return;
    }
    const sel = hasSelection() ? {startIndex: selStart, endIndex: selEnd} : null;
    let xMin = Infinity;
    let yMin = Infinity;
    let xMax = -Infinity;
    let yMax = -Infinity;
    const startIndex = selStart ?? 0;
    const endIndex = selEnd ?? streams.positions.length - 1;
    for (let i = startIndex; i < endIndex + 1; i++) {
        if (streams.course[i] !== mapCourseId) {
            continue;
        }
        const pos = streams.positions[i];
        xMin = Math.min(xMin, pos[0]);
        yMin = Math.min(yMin, pos[1]);
        xMax = Math.max(xMax, pos[0]);
        yMax = Math.max(yMax, pos[1]);
    }
    console.warn("center map", xMin, yMax, xMax, yMin); // XXX
    if (Number.isFinite(xMin) && Number.isFinite(yMin)) {
        zwiftMap.setBounds([xMin, yMax], [xMax, yMin], {padding: [0.2, 0.2, 0.34]});
    } // XXX else setCenter(0, 0); setZoom(0.5)?
}


function sliceOverlap(a, b) {
    return Math.max(0, Math.min(a.endIndex, b.endIndex) - Math.max(a.startIndex, b.startIndex));
}


function updateMap() {
    let courseId;
    let sel;
    if (hasSelection()) {
        sel = {startIndex: selStart, endIndex: selEnd};
        let mostOverlap = -1;
        const tabs = {};
        for (let i = 0; i < coursePartitions.length; i++) {
            const p = coursePartitions[i];
            const overlap = tabs[p.courseId] = sliceOverlap(sel, p) + (tabs[p.courseId] || 0);
            if (overlap >= mostOverlap) {
                courseId = p.courseId;
                mostOverlap = overlap;
            }
        }
    } else {
        courseId = coursePartitions[coursePartitions.length - 1].courseId;
    }
    if (mapCourseId !== courseId) {
        setMapCourse(courseId);
        return;
    }
    let histCnt = 0;
    let histAlterations;
    for (let i = 0; i < streamPartitions.length; i++) {
        const p = streamPartitions[i];
        if (p.courseId !== courseId) {
            continue;
        }
        const positions = streams.positions.slice(p.startIndex, p.endIndex + 1);
        const simplify = positions.length > 1000 ? pathSimplifyCM : 0;
        let path = mapHistPaths[histCnt];
        if (path?.courseId !== courseId || path.startIndex !== p.startIndex || path.endIndex !== p.endIndex) {
            histAlterations = true;
            if (path) {
                zwiftMap.updateHighlightLine(path, positions, {simplify});
            } else {
                path = zwiftMap.addHighlightLine(positions, `history-${histCnt}`, {simplify, layer: 'low'});
                mapHistPaths.push(path);
            }
            path.courseId = courseId;
            path.startIndex = p.startIndex;
            path.endIndex = p.endIndex;
        }
        histCnt++;
    }
    for (let i = histCnt; i < mapHistPaths.length; i++) {
        zwiftMap.removeHighlightLine(mapHistPaths[i]);
    }
    mapHistPaths.length = histCnt;
    if (histAlterations) {
        zwiftMap.startEnt.setPosition(streams.positions[mapHistPaths[0].startIndex]);
        zwiftMap.endEntity.setPosition(streams.positions[mapHistPaths[mapHistPaths.length - 1].endIndex]);
    }
    let hiCnt = 0;
    if (sel) {
        for (let i = 0; i < streamPartitions.length; i++) {
            const p = streamPartitions[i];
            if (p.courseId !== courseId || !sliceOverlap(sel, p)) {
                continue;
            }
            const startIndex = Math.max(sel.startIndex, p.startIndex);
            const endIndex = Math.min(sel.endIndex, p.endIndex);
            const positions = streams.positions.slice(startIndex, endIndex + 1);
            const simplify = positions.length > 1000 ? pathSimplifyCM : 0;
            let path = mapHighlightPaths[hiCnt];
            if (path?.courseId !== courseId || path.startIndex !== startIndex || path.endIndex !== endIndex) {
                if (path) {
                    zwiftMap.updateHighlightLine(path, positions, {simplify});
                } else {
                    path = zwiftMap.addHighlightLine(positions, `highlight-${hiCnt}`,
                                                     {simplify, color: highlightLineColor});
                    mapHighlightPaths.push(path);
                }
                path.courseId = courseId;
                path.startIndex = startIndex;
                path.endIndex = endIndex;
            }
            hiCnt++;
        }
    }
    for (let i = hiCnt; i < mapHighlightPaths.length; i++) {
        zwiftMap.removeHighlightLine(mapHighlightPaths[i]);
    }
    mapHighlightPaths.length = hiCnt;
}


function setMapCourse(courseId) {
    mapCourseId = courseId;
    const title = worldList.find(x => x.courseId === courseId)?.name;
    document.querySelector('#world-map-title').textContent = title || '';
    zwiftMap.setDragOffset(0, 0);
    autoCenterMap = true; // must follow set-drag-offset
    zwiftMap.setCourse(courseId);  // bg okay, use `course` event for updates
}


export async function main() {
    Common.initInteractionListeners();
    [athlete, templates, nationFlags, worldList, powerZones] = await Promise.all([
        Common.rpc.getAthlete(athleteIdent),
        getTemplates([
            'main',
            'overview',
            'selection-stats',
            'peak-efforts',
            'segment-results',
            'segments-list',
            'laps-list',
            'events-list',
        ]),
        Common.initNationFlags(),
        Common.getWorldList({all: true}),
        Common.rpc.getPowerZones(1),
    ]);
    await renderSurgicalTemplate('#content', templates.main, {
        loading: true,
        nationFlags,
        worldList,
        peakFormatters,
    });
    if (!athlete) {
        console.warn("Unrecoverable state: page reload required if this is transient");
        return;
    }
    updateTitle(athlete);
    const contentEl = document.querySelector('#content');
    elevationChart = createElevationChart(contentEl.querySelector('#elevation-chart'));
    streamStackCharts = createStreamStackCharts(contentEl.querySelector('.chart-holder.stream-stack .chart'));
    powerZonesChart = createTimeInPowerZonesPie(contentEl.querySelector('nav .time-in-power-zones'));
    packTimeChart = createPackTimeChart(contentEl.querySelector('nav .pack-time'));
    zwiftMap = new SauceZwiftMap({
        el: document.querySelector('#map-holder'),
        worldList,
        zoomMin: 0.05,
        fpsLimit: 30,
        autoCenter: false,
        zoomPriorityTilt: false,
    });
    window.zwiftMap = zwiftMap; // debug
    new ResizeObserver(() => {
        if (autoCenterMap) {
            centerMap();
        }
    }).observe(zwiftMap.el);
    zwiftMap.addEventListener('drag', ev => autoCenterMap &&= !ev.isUserInteraction);
    zwiftMap.addEventListener('zoom', ev => autoCenterMap &&= !ev.isUserInteraction);
    zwiftMap.addEventListener('course', ev => {
        if (autoCenterMap) {
            centerMap();
        }
        updateMap();
    });
    zwiftMap.startEnt = new MapEntity('start');
    zwiftMap.startEnt.transition.incDisabled();
    zwiftMap.addEntity(zwiftMap.startEnt);
    zwiftMap.endEntity = new MapEntity('end');
    zwiftMap.endEntity.transition.incDisabled();
    zwiftMap.addEntity(zwiftMap.endEntity);
    zwiftMap.cursorEntity = new MapEntity('cursor');
    zwiftMap.cursorEntity.transition.incDisabled();
    zwiftMap.addEntity(zwiftMap.cursorEntity);

    document.querySelector('#map-resizer').addEventListener('pointerdown', ev => {
        const abrt = new AbortController();
        const wrap = document.querySelector('#map-wrap');
        const rect = wrap.getBoundingClientRect();
        const initY = ev.y;
        addEventListener('pointermove', ev => {
            wrap.style.setProperty('height', `${rect.height + (ev.y - initY)}px`);
        }, {signal: abrt.signal});
        addEventListener('pointercancel', () => abrt.abort(), {signal: abrt.signal});
        addEventListener('pointerup', () => abrt.abort(), {signal: abrt.signal});
    });
    document.querySelector('.button.export-file').addEventListener('click', () => {
        const started = new Date(athleteData.created);
        const name = `${athlete ? athlete.fLast : athleteIdent} - ${started.toLocaleString()}`;
        exportFITActivity(name);
    });
    contentEl.addEventListener('dblclick', ev => {
        if (ev.target.closest('header:has(.expander)')) {
            window.getSelection().removeAllRanges(); // prevent selecting text
            ev.target.closest('section').classList.toggle('compressed');
        }
    });
    contentEl.addEventListener('click', ev => {
        const expanderBtn = ev.target.closest('header > .expander');
        if (expanderBtn) {
            ev.target.closest('section').classList.toggle('compressed');
            return;
        }
        const actionBtn = ev.target.closest('.button[data-action]');
        if (actionBtn) {
            handleActionButton(actionBtn, ev);
            return;
        }
        const row = ev.target.closest('table.selectable > tbody > tr:not(.details)');
        if (!row) {
            return;
        }
        const deselecting = row.classList.contains('selected');
        let entry, source;
        if (!deselecting) {
            if (row.dataset.peakSource) {
                const period = Number(row.dataset.peakPeriod);
                const peak = athleteData.stats[row.dataset.peakSource].peaks[period];
                if (peak.ts != null) {
                    const endIndex = streams.time.indexOf(peak.time);
                    const startIndex = Common.binarySearchClosest(streams.time, peak.time - period);
                    entry = {startIndex, endIndex, period};
                    source = 'peaks';
                }
            } else if (row.dataset.source) {
                const slices = {
                    laps: lapSlices,
                    segments: segmentSlices,
                    events: eventSlices,
                }[row.dataset.source];
                entry = slices && slices[Number(row.dataset.index)];
                if (entry) {
                    source = row.dataset.source;
                } else {
                    console.error('View vs backend data mismatch', row.dataset.source, row.dataset.index);
                }
            }
        }
        deselectAllSources();
        if (entry) {
            selectionEntry = entry;
            selectionSource = source;
            row.classList.add('selected');
            setSelection(entry);
            if (source === 'segments') {
                row.parentElement.querySelectorAll(':scope > .expanded')
                    .forEach(x => x.classList.remove('expanded'));
                row.classList.add('expanded');
                row.scrollIntoView({behavior: 'smooth', container: 'nearest'});
                updateSegmentResults(entry).then(redrawn => {
                    // handle async resized expansion..
                    if (redrawn) {
                        const row = contentEl.querySelector('.segments-list > tbody > tr.selected');
                        row.scrollIntoView({behavior: 'smooth', container: 'nearest'});
                    }
                });  // bg okay
            }
        } else {
            selectionSource = selectionEntry = null;
            setSelection();
        }
    }, {capture: true});  // capture because we want to beat expander table click handler

    let updateSegmentsTimout;
    contentEl.addEventListener('input', async ev => {
        const segResPeriod = ev.target.closest('select[name="segment-results-period"]');
        if (segResPeriod) {
            clearTimeout(updateSegmentsTimout);
            Common.settingsStore.set('segmentResultsPeriod', segResPeriod.value);
            if (selectionSource === 'segments' && selectionEntry) {
                updateSegmentResults(selectionEntry);  // bg okay
            }
            return;
        }
        const segLimit = ev.target.closest('input[name="segment-results-limit"]');
        if (segLimit) {
            clearTimeout(updateSegmentsTimout);
            Common.settingsStore.set('segmentResultsLimit', Math.max(10, Math.min(100, +segLimit.value)));
            updateSegmentsTimout = setTimeout(() => {
                if (selectionSource === 'segments' && selectionEntry) {
                    updateSegmentResults(selectionEntry);  // bg okay
                }
            }, 500);
            return;
        }
        const peakSource = ev.target.closest('select[name="peak-effort-source"]');
        if (peakSource) {
            Common.settingsStore.set('peakEffortSource', peakSource.value);
            if (selectionSource === 'peaks') {
                selectionSource = selectionEntry = null;
                deselectAllSources();
                setSelection();
            }
            await updatePeaksTemplate();
            return;
        }
    });

    const priStackChart = streamStackCharts[0];
    priStackChart.addEventListener('brush', ev => {
        if (ev.detail.source === 'api') {
            return;
        }
        if (!ev.detail.active) {
            selStart = selEnd = null;
        } else {
            let x1 = ev.detail.xValueStart ?? priStackChart.xCoordToValue(ev.detail.xCoordStart);
            let x2 = ev.detail.xValueEnd ?? priStackChart.xCoordToValue(ev.detail.xCoordEnd);
            if (x1 !== x2 && Number.isFinite(x1) && Number.isFinite(x2)) {
                if (x1 > x2) {
                    ({0: x2, 1: x1} = [x1, x2]);
                }
                selStart = Common.binarySearchClosest(streams.time, x1 / 1000);
                selEnd = Common.binarySearchClosest(streams.time, x2 / 1000);
            }
        }
        elevationChart.setBrush(hasSelection() ? {
            xValueStart: streams.distance[selStart],
            xValueEnd: streams.distance[selEnd],
        } : null);
    });

    let setZoomAF;
    elevationChart.addEventListener('brush', ev => {
        if (ev.detail.source !== 'api') {
            if (!ev.detail.active) {
                selStart = selEnd = null;
            } else {
                let x1 = ev.detail.xValueStart ?? elevationChart.xCoordToValue(ev.detail.xCoordStart);
                let x2 = ev.detail.xValueEnd ?? elevationChart.xCoordToValue(ev.detail.xCoordEnd);
                if (x1 !== x2 && Number.isFinite(x1) && Number.isFinite(x2)) {
                    if (x1 > x2) {
                        ({0: x2, 1: x1} = [x1, x2]);
                    }
                    selStart = Common.binarySearchClosest(streams.distance, x1);
                    selEnd = Common.binarySearchClosest(streams.distance, x2);
                }
            }
            cancelAnimationFrame(setZoomAF);
            setZoomAF = requestAnimationFrame(() => {
                const zoom = hasSelection() ?
                    {xValueRange: [streams.time[selStart] * 1000, streams.time[selEnd] * 1000]} :
                    null;
                for (let i = 0; i < streamStackCharts.length; i++) {
                    streamStackCharts[i].setZoom(zoom);
                }
            });
        }
        updateMap();
        schedUpdateSelectionStats();
    });
        
    let wasBrushing = false;
    function onPointerBrush(ev) {
        if (ev.detail.source !== 'pointer') {
            return;
        }
        const brushing = ev.detail.livePointer;
        if (brushing !== wasBrushing) {
            document.dispatchEvent(new Event(brushing ? 'brushing-started' : 'brushing-finished'));
        }
        wasBrushing = brushing;
    }

    elevationChart.addEventListener('brush', onPointerBrush);
    priStackChart.addEventListener('brush', onPointerBrush);

    function onTooltip(ev) {
        const {x, chart, source, active} = ev.detail;
        if (source === 'api') {
            return;
        }
        const otherChart = chart === elevationChart ? streamStackCharts[0] : elevationChart;
        if (active) {
            const index = chart.findNearestFromXCoord(x)?.index;
            const pos = streams.positions[index];
            const showOnMap = pos != null && streams.course[index] === mapCourseId;
            if (showOnMap) {
                zwiftMap.cursorEntity.setPosition(pos);
            }
            zwiftMap.cursorEntity.toggleHidden(!showOnMap);
            otherChart.setTooltipPosition({index});
            otherChart.showTooltip();
        } else if (!otherChart.isTooltipPointing()) {
            otherChart.hideTooltip();
        }
    }

    elevationChart.addEventListener('tooltip', onTooltip);
    streamStackCharts[0].addEventListener('tooltip', onTooltip);
    document.addEventListener('brushing-started', () => {
        if (selectionSource) {
            selectionSource = selectionEntry = null;
            deselectAllSources();
            packTimeChart.updateData();
        }
    });
    document.addEventListener('brushing-finished', () => centerMap());

    updateLoop();
}


function handleActionButton(btn, ev) {
    if (btn.dataset.action === 'refresh-segment-results') {
        if (selectionSource === 'segments' && selectionEntry) {
            updateSegmentResults(selectionEntry);
        }
    }
}


function deselectAllSources() {
    document.querySelectorAll('table.selectable tr.selected').forEach(x => x.classList.remove('selected'));
    document.querySelectorAll('table.selectable tr.expanded').forEach(x => x.classList.remove('expanded'));
}


function setSelection(entry) {
    selStart = entry?.startIndex ?? null;
    selEnd = entry?.endIndex ?? null;
    let elBrush, streamZoom;
    if (hasSelection()) {
        elBrush = {
            xValueStart: streams.distance[selStart],
            xValueEnd: streams.distance[selEnd],
        };
        streamZoom = {
            xValueRange: [streams.time[selStart] * 1000, streams.time[selEnd] * 1000]
        };
    }
    elevationChart.setBrush(elBrush);
    for (const x of streamStackCharts) {
        x.setZoom(streamZoom);
    }
    packTimeChart.updateData();
    document.dispatchEvent(new Event('brushing-finished'));
}


async function getEventSegmentResults(segment) {
    // WARNING: this is a hack but I've worked the problem and can find no better solution to the
    // core issue with segment results.  We want to know the eventDistance for each segment result
    // but zwift does not include this.  Our local sparse data collection does but is incomplete.
    // Axioms:
    //   1: Non-live segment API does not include event-subgroup-id.
    //   2. Non-live segment API includes repeated athlete results and can be filtered by dates.
    //   3. Live segment API only returns 1 result per athlete and has no date filters.
    //   4. We must handle late joining.
    //   5. We need to correlate the segment clicked on, which has a specific eventDistance, with the
    //      competitors segment results that come from a segment API (thus lacking eventDistance).
    //   6. Athletes may have quit the event but have stayed on course.  We will wrongly include these segment
    //      results until it's determined that the event is over.
    //   7. Segments can appear multiple times per route.
    //   8. Segments can appear multiple times per event when routes lap.
    //   9. Both #8 and #7 can be true simultainiously.

    // 1. Get every segment result that could possibly be during this event...
    const sg = await Common.getEventSubgroup(segment.eventSubgroupId);
    const now = await Common.getRealTime();
    const isFinished = sg.estimatedFinish < now;
    const filter = {
        from: sg.ts,
        to: sg.estimatedFinish
    };
    const segmentEndTS = segment.startServerTime + segment.stats.elapsedTime * 1000;
    let results = await Common.rpc.getSegmentResults(segment.segmentId, filter);
    if (!results.length) {
        return;
    }
    results.sort((a, b) => a.ts - b.ts);

    // 2. Decide which athletes are apart of the event.
    let evResults;
    let evAthletes;
    if (isFinished) {
        // Safe to filter by results, DNFs get pruned now..
        evResults = await Common.rpc.getEventSubgroupResults(segment.eventSubgroupId);
        evAthletes = new Set(evResults.map(x => x.profileId));
        for (const {profileId, activityData} of evResults) {
            const endOfRaceSegmentGrace = 30_000;
            const endTS = +new Date(activityData.endDate) + endOfRaceSegmentGrace;
            // Note: late join information is NOT captured by activityData.durationInMilliseconds.
            // This value is just the event finish time and unrelated to join offset.
            results = results.filter(x => x.athleteId !== profileId || x.ts <= endTS);
        }
    } else {
        // Unsafe to use results yet, so use more inclusive entrants as filter set.
        // Athletes that quit will be included until such time that the event result
        // can be verified.
        const entrants = await Common.rpc.getEventSubgroupEntrants(segment.eventSubgroupId);
        evAthletes = new Set(entrants.map(x => x.id));
    }
    const pendingAthletes = new Set();
    results = results.filter(x => {
        if (evAthletes.has(x.athleteId)) {
            pendingAthletes.add(x.athleteId);
            return true;
        }
    });
    if (!results.length) {
        return;
    }

    // 3. Find the best matching segment results using highest to lowest confidence methods...
    if (evResults) {
        // Tier 1: Since only finished athletes are in consideration we can safely organize
        // the results by their relative offset from the end.  I.e. Even if you late join and
        // complete just 1 segment in a multilap race, we know it was the last segment. [GOOD]
        const ourResults = results.filter(x => x.athleteId === athleteData.athleteId);
        const ourResultsByProx = ourResults.toSorted((a, b) =>
            Math.abs(a.ts - segmentEndTS) - Math.abs(b.ts - segmentEndTS));
        const nearest = ourResultsByProx[0];
        if (nearest && Math.abs(nearest.ts - segmentEndTS) < 15_000) {
            const endOfft = ourResults.indexOf(nearest) - ourResults.length;
            for (const {profileId, lateJoin} of evResults) {
                pendingAthletes.delete(profileId);
                const candidates = results.filter(x => x.athleteId === profileId);
                const r = candidates.at(endOfft);
                if (r) {
                    results = results.filter(x => x.athleteId !== profileId || x === r);
                } else {
                    if (!lateJoin) {
                        console.warn("Could not find same segment result based on end offset:",
                                     endOfft, candidates);
                    }
                    results = results.filter(x => x.athleteId !== profileId);
                }
            }
        } else {
            // We may have quit.. fallthrough...
            console.warn("Did not find this segment in the results!", segment, ourResults);
        }
    }
    // Tier 2: Look for intersection with our local athlete-data collections [BAD]..
    for (const athleteId of pendingAthletes) {
        const candidates = results.filter(x => x.athleteId === athleteId);
        const locals = (await Common.rpc.getAthleteSegments(athleteId, {active: true}))
            ?.filter(x => x.segmentId === segment.segmentId &&
                          x.eventSubgroupId === segment.eventSubgroupId);
        if (locals && locals.length) {
            locals.sort((a, b) => Math.abs(a.endEventDistance - segment.endEventDistance) -
                                  Math.abs(b.endEventDistance - segment.endEventDistance));
            const local = locals[0];
            if (Math.abs(local.endEventDistance - segment.endEventDistance) < 100) {
                if (local.active) {
                    results = results.filter(x => x.athleteId !== athleteId);
                    continue;
                }
                const localEndTS = local.startServerTime + local.stats.elapsedTime * 1000;
                candidates.sort((a, b) => Math.abs(a.ts - localEndTS) - Math.abs(b.ts - localEndTS));
                const nearest = candidates[0];
                if (Math.abs(nearest.ts - localEndTS) < 20_000) {
                    results = results.filter(x => x.athleteId !== athleteId || x === nearest);
                } else {
                    // In some instances the segment results API misses entries.
                    console.error("Unexpected incongruity in local segment data", nearest.ts - localEndTS,
                                  nearest, local);
                    results = results.filter(x => x.athleteId !== athleteId);
                }
                continue;
            }
        }
        // Tier 3: LoFi guess using time proximity [UGLY]..
        candidates.sort((a, b) => Math.abs(a.ts - segmentEndTS) - Math.abs(b.ts - segmentEndTS));
        const nearest = candidates[0];
        const gap = Math.abs(nearest.ts - segmentEndTS);
        if (gap < 240_000) {
            if (gap > 90_000) {
                console.warn("Very low confidence result entry:", gap, nearest);
                nearest.lowConfidence = true;
            }
            results = results.filter(x => x.athleteId !== athleteId || x === nearest);
        } else {
            results = results.filter(x => x.athleteId !== athleteId);
        }
    }
    for (const x of results) {
        x.eventSubgroup = sg;
    }
    return {results, type: isFinished ? 'event' : 'event-tentative'};
}


async function updateSegmentResults(segment) {
    if (segment.eventSubgroupId) {
        const ret = await getEventSegmentResults(segment);
        if (ret) {
            segmentResults = ret.results;
            segmentResultsType = ret.type;
        } else {
            console.warn("No segment results for:", segment.name, segment.segmentId);
            segmentResults = segmentResultsType = null;
        }
    } else {
        const segmentEndTS = segment.startServerTime + segment.stats.elapsedTime * 1000;
        const filter = {
            to: segmentEndTS + 600_000,
            limit: Math.max(10, Math.min(100, settings.segmentResultsLimit || 10)),
        };
        if (settings.segmentResultsPeriod === 'day') {
            filter.from = segmentEndTS - 86400_000;
        } else {
            filter.from = segmentEndTS - 3600_000;
        }
        segmentResults = await Common.rpc.getSegmentResults(segment.segmentId, filter);
        segmentResultsType = 'recent';
    }
    if (segmentResults) {
        segmentResults.sort((a, b) => a.elapsed - b.elapsed);
        console.debug('Segment results:', segmentResults);
    }
    return await renderSegments();
}


function renderSegments() {
    const selected = selectionSource === 'segments' ? segmentSlices.indexOf(selectionEntry) : undefined;
    return renderSurgicalTemplate('section.segments-holder', templates.segmentsList, {
        streams,
        segmentSlices,
        selected,
        results: segmentResults,
        type: segmentResultsType,
        period: settings.segmentResultsPeriod || 'hour',
        limit: settings.segmentResultsLimit || 10,
    });
}


async function updatePeaksTemplate() {
    const source = settings.peakEffortSource || 'power';
    const formatter = peakFormatters[source];
    const peaks = athleteData?.stats?.[source]?.peaks;
    if (peaks) {
        for (const [_period, x] of Object.entries(peaks)) {
            if (x.time == null) {
                continue;
            }
            const period = Number(_period);
            const start = streams.time[Common.binarySearchClosest(streams.time, x.time - period)];
            const powerRoll = rolls.power.slice(start, x.time);
            const elapsedTime = powerRoll.elapsed();
            const powerAvg = powerRoll.avg();
            const np = powerRoll.np();
            x.rank = athlete?.weight ?
                Sauce.power.rank(elapsedTime, powerAvg, np, athlete.weight, athlete.gender) :
                null;
        }
    }
    await renderSurgicalTemplate('.peak-efforts', templates.peakEfforts, {
        source,
        peaks,
        formatter,
        sport,
        selected: selectionSource === 'peaks' ? selectionEntry.period : null,
    });
}


async function updateLoop() {
    let offline;
    do {
        try {
            await updateAll();
            if (offline) {
                console.info("Connection to Sauce restored");
                offline = false;
            }
        } catch(e) {
            if (e instanceof TypeError && e.message.match(/fetch/)) {
                if (!offline) {
                    console.warn("Connection to Sauce unavailable");
                    offline = true;
                }
            } else {
                console.error("Update problem:", e);
            }
        }
        await Common.sleep(refreshInterval);
    }
    while (refreshInterval);
}


function replaceObject(target, source) {
    // Maintain identity of target object but replace contents with source (shallow)
    Object.assign(target, source);
    for (const x of Object.keys(target)) {
        if (!Object.hasOwn(source, x)) {
            delete target[x];
        }
    }
    return target;
}


async function updateAllData({reset}={}) {
    const [newAthleteData, newStreams, newLaps, newSegments, newEvents] = await Promise.all([
        Common.rpc.getAthleteData(athleteIdent),
        Common.rpc.getAthleteStreams(athleteIdent, {startTime: streams.time.at(-1) + 1e-6 || 0}),
        Common.rpc.getAthleteLaps(athleteIdent, {endTime: lapSlices._offt, active: true}),
        Common.rpc.getAthleteSegments(athleteIdent, {endTime: segmentSlices._offt, active: true}),
        Common.rpc.getAthleteEvents(athleteIdent, {endTime: eventSlices._offt, active: true}),
    ]);
    const changed = {
        reset,
        athleteData: athleteData?.created !== newAthleteData?.created,
        sport: sport !== newAthleteData?.state?.sport,
    };
    if (changed.athleteData && streams.time.length) {
        console.debug("Data reset detected");
        resetData();
        deselectAllSources();
        setSelection();
        return await updateAllData({reset: true});
    }
    athleteData = newAthleteData;
    sport = newAthleteData?.state?.sport;
    if (changed.sport) {
        console.debug("Setting sport to:", sport);
    }
    if (newLaps?.length) {
        changed.laps = true;
        for (const lap of newLaps) {
            const existingIdx = lapSlices.findLastIndex(x => x.id === lap.id);
            if (existingIdx !== -1) {
                replaceObject(lapSlices[existingIdx], lap);
            } else {
                console.debug("New lap found:", lapSlices.length, lap.id);
                lapSlices.push(lap);
            }
        }
        lapSlices._offt = Math.max(...lapSlices.filter(x => !x.active).map(x => x.end));
    }
    if (athleteData) {
        changed.athlete = JSON.stringify({...athlete, updated: null}) !==
                          JSON.stringify({...athleteData.athlete, updated: null});
        if (changed.athlete) {
            athlete = athleteData.athlete;
            console.debug("Athlete updated:", athlete?.fullname);
        }
    }
    if (newStreams?.time?.length) {
        changed.streams = true;
        newStreams.positions = [];
        newStreams.course = [];
        coursePartitions.length = 0;
        for (const l of lapSlices) {
            const tail = coursePartitions.at(-1);
            if (!tail || tail.courseId !== l.courseId) {
                coursePartitions.push({courseId: l.courseId, startIndex: l.startIndex, endIndex: l.endIndex});
            } else {
                tail.endIndex = l.endIndex;
            }
        }
        let posOfft = 0;
        for (const cPart of coursePartitions) {
            if (cPart.endIndex < streams.positions.length + posOfft) {
                console.warn("skip course range:", cPart.courseId, cPart.startIndex, cPart.endIndex, streams.positions.length, posOfft);
                continue;
            }
            const tailPart = streamPartitions.at(-1);
            if (!tailPart || tailPart.courseId !== cPart.courseId) {
                streamPartitions.push({
                    courseId: cPart.courseId,
                    startIndex: cPart.startIndex,
                    endIndex: cPart.endIndex,
                });
            } else if (tailPart.startIndex === cPart.startIndex) {
                if (tailPart.endIndex === cPart.endIndex) debugger;
                if (tailPart.endIndex > cPart.endIndex) debugger;
                tailPart.endIndex = cPart.endIndex;
            } else {
                debugger;
            }
            const worldMeta = worldList.find(x => x.courseId === cPart.courseId);
            const rangeLen = cPart.endIndex + 1 - streams.positions.length;
            for (let i = posOfft; i < rangeLen; i++) {
                const pos = latlngToPosition(newStreams.latlng[i], worldMeta);
                newStreams.positions.push([Math.round(pos[0]), Math.round(pos[1])]);
                newStreams.course.push(cPart.courseId);
            }
            posOfft = rangeLen;
        }
        if (!Object.values(newStreams).every(x => x.length === newStreams.time.length)) {
            console.error('Unaligned streams, unable to continue', newStreams);
            throw Error("Invalid Stream Data");
        }
        let prevPos = streams.positions.at(-1) ?? newStreams.positions[0];
        let prevTime = streams.time.at(-1) ?? newStreams.time[0];
        const maxKph = 200;  // exceeding this is a teleport, partition it
        const maxMpsSq = (maxKph / 3.6) ** 2;
        const baseIdx = streams.time.length;
        for (let i = 0; i < newStreams.time.length; i++) {
            const pos = newStreams.positions[i];
            const dpx = (pos[0] - prevPos[0]) / 100;  // cm -> m
            const dpy = (pos[1] - prevPos[1]) / 100;  // cm -> m
            const dPosDistSq = (dpx * dpx) + (dpy * dpy);
            const dt = newStreams.time[i] - prevTime;
            const mpsSq = dPosDistSq / (dt * dt);
            if (mpsSq > maxMpsSq) {
                const idx = baseIdx + i;
                const part = streamPartitions.find(x => x.startIndex <= idx && x.endIndex >= idx);
                if (!part) {
                    throw new Error("Internal Error");
                }
                if (part.startIndex !== idx) {
                    streamPartitions.splice(streamPartitions.indexOf(part) + 1, 0, {
                        courseId: part.courseId,
                        startIndex: idx,
                        endIndex: part.endIndex,
                    });
                    part.endIndex = idx - 1;
                }
            }
            streams.positions.push(pos);
            streams.course.push(newStreams.course[i]);
            streams.active.push(newStreams.active[i]);
            streams.altitude.push(newStreams.altitude[i]);
            streams.cadence.push(newStreams.cadence[i]);
            streams.distance.push(newStreams.distance[i]);
            streams.draft.push(newStreams.draft[i]);
            streams.hr.push(newStreams.hr[i]);
            streams.speed.push(newStreams.speed[i]);
            streams.time.push(newStreams.time[i]);
            streams.wbal.push(newStreams.wbal[i]);
            const watts = newStreams.power[i];
            streams.power.push(watts);
            rolls.power.add(newStreams.time[i], (watts || newStreams.active[i]) ? watts : new Sauce.data.Pad(watts));
            prevPos = pos;
            prevTime = newStreams.time[i];
        }
    }
    if (newSegments?.length) {
        changed.segments = true;
        const missing = new Set(newSegments.map(x => x.segmentId).filter(x => !segmentInfos.has(x)));
        if (missing.size) {
            for (const x of await Common.getSegments(Array.from(missing))) {
                segmentInfos.set(x.id, x);
            }
        }
        for (const x of newSegments) {
            x.segment = segmentInfos.get(x.segmentId);
            const existingIdx = segmentSlices.findIndex(xx => xx.id === x.id);
            if (existingIdx !== -1) {
                replaceObject(segmentSlices[existingIdx], x);
            } else {
                console.debug("New segment found:", x.segmentId, x.id);
                segmentSlices.push(x);
            }
        }
        segmentSlices._offt = Math.max(...segmentSlices.filter(x => !x.active).map(x => x.end));
    }
    if (newEvents?.length) {
        changed.events = true;
        for (const x of newEvents) {
            x.eventSubgroup = await Common.getEventSubgroup(x.eventSubgroupId);
            if (x.active) {
                x.place = athleteData.eventPosition;
                x.participants = athleteData.eventParticipants;
            } else {
                const results = await Common.rpc.getEventSubgroupResults(x.eventSubgroupId);
                console.warn("slow/expensive fetch...", results);
                const ourResult = results.find(x => x.profileId === athleteData.athleteId);
                if (ourResult) {
                    x.place = ourResult.rank;
                }
            }
            const existingIdx = eventSlices.findIndex(xx => xx.id === x.id);
            if (existingIdx !== -1) {
                replaceObject(eventSlices[existingIdx], x);
            } else {
                console.debug("New event found, subgroup:", x.eventSubgroup?.name || x.eventSubgroupId);
                eventSlices.push(x);
            }
        }
        eventSlices._offt = Math.max(...eventSlices.filter(x => !x.active).map(x => x.end));
    }
    return changed;
}


function updateTitle(atlete) {
    const baseTitle = document.head.querySelector('title').textContent;
    const titleEl = document.querySelector('#titlebar header .title');
    if (!titleEl._origText) {
        titleEl._origText = titleEl.textContent;
    }
    const name = athlete?.sanitizedFullname;
    if (name) {
        document.title = `${name} - ${baseTitle}`;
        titleEl.textContent = `${name} - ${titleEl._origText}`;
    } else {
        document.title = baseTitle;
        titleEl.textContent = titleEl._origText;
    }
}


async function updateAll() {
    if (!Common.isVisible()) {
        return;
    }
    await renderAllUpdates(await updateAllData());
}


async function renderAllUpdates(changed) {
    if (changed.athlete) {
        updateTitle(athlete);
    }
    if (changed.sport || changed.reset) {
        Charts.setSport(sport);
    }
    if (changed.reset) {
        for (const x of mapHistPaths) {
            zwiftMap.removeHighlightLine(x);
        }
        mapHistPaths.length = 0;
        for (const x of mapHighlightPaths) {
            zwiftMap.removeHighlightLine(x);
        }
        mapHighlightPaths.length = 0;
    }
    if (changed.athleteData || changed.reset) {
        document.querySelector('#content').classList.toggle('no-data', !athleteData);
        const exportBtn = document.querySelector('.button.export-file');
        if (athleteData) {
            exportBtn.removeAttribute('disabled');
            console.debug("Athlete-data creation:", H.datetime(athleteData.created));
        } else {
            exportBtn.setAttribute('disabled', 'disabled');
            console.debug("Athlete-data not available");
        }
    }
    let doSetSelection;
    if (changed.segments || changed.reset) {
        if (selectionSource === 'segments') {
            doSetSelection = true;
            if (!segmentSlices.includes(selectionEntry)) {
                selectionSource = selectionEntry = null;
            }
        }
        renderSegments();  // bg okay
    }
    if (changed.laps || changed.reset) {
        if (selectionSource === 'laps') {
            doSetSelection = true;
            if (!lapSlices.includes(selectionEntry)) {
                selectionSource = selectionEntry = null;
            }
        }
        renderSurgicalTemplate('section.laps-holder', templates.lapsList, {
            streams,
            lapSlices,
            selected: lapSlices.indexOf(selectionEntry),
        });  // bg okay
    }
    if (changed.events || changed.reset) {
        if (selectionSource === 'events') {
            doSetSelection = true;
            if (!eventSlices.includes(selectionEntry)) {
                selectionSource = selectionEntry = null;
            }
        }
        renderSurgicalTemplate('section.events-holder', templates.eventsList, {
            streams,
            eventSlices,
            selected: eventSlices.indexOf(selectionEntry),
        });  // bg okay
        document.querySelector('section.events-holder').classList.toggle('empty', !eventSlices.length);
    }
    if (changed.streams || changed.reset) {
        if (!selectionEntry) {
            doSetSelection = true;
        }
        for (const x of streamStackCharts) {
            x.updateData();
        }
        elevationChart.updateData();
        powerZonesChart.updateData();
        packTimeChart.updateData();
        schedUpdateSelectionStats();
        updatePeaksTemplate();  // bg okay
    }
    if (doSetSelection) {
        setSelection(selectionEntry);
    }
    renderSurgicalTemplate('header.overview', templates.overview, {nationFlags});  // bg okay
}


export async function settingsMain() {
    Common.initInteractionListeners();
    await Common.initSettingsForm('form')();
}
