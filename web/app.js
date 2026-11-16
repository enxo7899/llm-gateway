// Operator console. Runs the real gateway from ../src against the simulated providers.
import { virtualClock } from '../src/clock.js';
import { mulberry32 } from '../src/rng.js';
import { Gateway } from '../src/gateway.js';
import { aggregate } from '../src/audit.js';
import { createSimProviders, generateDay, DAY_INCIDENTS, HOUR } from '../src/sim.js';
import { replayDay, summarise } from '../src/replay.js';
import { TEAMS, MODELS, SETTINGS } from '../src/config.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const eur = (n, d = 4) => `€${n.toFixed(d)}`;
const SEED = 2026;
const params = new URLSearchParams(location.search);
const instant = params.has('run');
if (instant) document.body.classList.add('instant');

const state = { env: null, traces: new Map(), selected: null, busy: false, results: null, traffic: null, team: 'support', manualTouched: false };

function buildEnv(incidents = [], startMs = 9 * HOUR) {
  const clock = virtualClock(startMs);
  const sim = createSimProviders({ seed: SEED, clock, incidents });
  const gateway = new Gateway({ providers: sim.providers, clock, rng: mulberry32(SEED + 1) });
  return { clock, sim, gateway, incidents };
}

const clockLabel = (ms) => {
  const t = Math.floor(ms / 1000) % 86400;
  return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map((n) => String(n).padStart(2, '0')).join(':');
};

const SAMPLES = {
  support: [
    'Draft a polite reply in Italian to a customer. Shipment VF-482913 is 3 days late because of a customs inspection at the border. Offer free re-delivery. Keep it under 90 words.',
    'Classify this customer message as one of: delay, damage, invoice, tracking, address, other. Reply with the label only.\n\nMessage: Tracking for VF-310442 has said "in transit" for five days now.',
    'How do I claim for a damaged parcel?',
  ],
  sales: [
    'Write a first-response email to Adriatic Tiles in Tirana. They asked for a quote for 18 pallets per week on the Tirana to Bari lane. Mention our weekly departures and ask for pickup hours.',
    'Extract company name, city and weekly pallet volume from this enquiry and return JSON.\n\nEnquiry: Hello, we are Olive & Co in Vlore and need about 12 pallets a week on Vlore to Brindisi.',
  ],
  ops: [
    'Extract container id, port and ETA from this note and return JSON.\n\nNote: VELU4821733 discharged at Durres 06:40, customs hold pending, ETA to depot 18:00.',
    '22 pallets are stuck at Bari because of a ferry cancellation at Bari. Compare two reroute options with cost, risk and customer impact, and recommend one.',
  ],
};
let sampleIdx = 0;

/* ---------- composer ---------- */
function buildTeams() {
  $('seg-team').innerHTML = Object.entries(TEAMS).map(([id, t], i) =>
    `<input type="radio" name="team" id="team-${id}" value="${id}" ${i === 0 ? 'checked' : ''}><label for="team-${id}">${t.label}</label>`).join('');
  $('seg-team').addEventListener('change', (e) => { state.team = e.target.value; teamHint(); });
  teamHint();
}
function teamHint() {
  const t = TEAMS[state.team];
  $('team-hint').textContent = `cap €${t.dailyCapEur.toFixed(2)}/day · ${t.rpm} req/min`;
}
const tier = () => Number(document.querySelector('input[name=tier]:checked').value);
function tierHint() {
  const names = { 1: 'cheapest model passes', 2: 'standard or better', 3: 'only the careful model' };
  $('tier-hint').textContent = names[tier()];
}
function setForm({ team, tier: t, prompt }) {
  if (team) { state.team = team; $(`team-${team}`).checked = true; teamHint(); }
  if (t) { $(`tier${t}`).checked = true; tierHint(); }
  if (prompt != null) $('prompt').value = prompt;
}
function setBusy(b) {
  state.busy = b;
  document.querySelectorAll('button').forEach((el) => { el.disabled = b; });
}

/* ---------- sending ---------- */
async function send({ team = state.team, tier: t = tier(), prompt = $('prompt').value, show = true, advance = true } = {}) {
  state.manualTouched = true;
  const { gateway, clock } = state.env;
  const res = await gateway.handle({ team, tier: t, prompt });
  state.traces.set(res.entry.id, { trace: res.trace, res, team, tier: t, at: res.entry.ts });
  if (state.traces.size > 80) state.traces.delete(state.traces.keys().next().value);
  if (advance) clock.advanceTo(clock.now() + 15000);
  if (show) { state.selected = res.entry.id; }
  render();
  return res;
}

/* ---------- trace ---------- */
const TYPE_LABEL = { email: 'email', phone: 'phone', iban: 'IBAN', card: 'card' };
function markPlaceholders(text) {
  return esc(text).replace(/\[(EMAIL|PHONE|IBAN|CARD)_\d+\]/g, (m) => `<mark>${m}</mark>`);
}
function traceLine(ev) {
  switch (ev.kind) {
    case 'rate_limit': return ev.ok ? ['RATE', `${ev.tokensLeft} requests left this minute for the team.`] : ['RATE', `Over the requests-per-minute limit. Retry in ${(ev.retryAfterMs / 1000).toFixed(1)} s.`, true];
    case 'redact': {
      if (!ev.total) return ['REDACT', 'No personal data found. Prompt sent as written.'];
      const parts = Object.entries(ev.counts).filter(([, n]) => n).map(([k, n]) => `${n} ${TYPE_LABEL[k]}`).join(', ');
      return ['REDACT', `${ev.total} item${ev.total > 1 ? 's' : ''} replaced before leaving the gateway (${parts}). The provider sees:<span class="sent">${markPlaceholders(ev.sent)}</span>`];
    }
    case 'cache': return ev.result === 'miss' ? ['CACHE', 'No cached answer for this team and tier.'] : ['CACHE', `${ev.result === 'exact' ? 'Exact' : 'Near-duplicate'} hit (similarity ${ev.similarity}). No provider called, cost €0.`];
    case 'route_plan': return ['ROUTE', `Tier ${ev.tier}. Cheapest first: ${ev.chain.map((c) => `<code>${esc(c)}</code>`).join(' ')}`];
    case 'budget': return ev.ok ? ['BUDGET', `Reserved ${eur(ev.reservedEur, 5)} worst case for <code>${ev.model}</code>.`] : ['BUDGET', `<code>${ev.model}</code> needs up to ${eur(ev.neededEur, 5)}: does not fit in what is left.`, true];
    case 'attempt': return ev.outcome === 'ok'
      ? ['ATTEMPT', `#${ev.n} <code>${ev.provider}/${ev.model}</code> answered in ${ev.ms} ms.`]
      : ['ATTEMPT', `#${ev.n} <code>${ev.provider}/${ev.model}</code> failed: ${ev.outcome.replace('http_', 'HTTP ')} after ${ev.ms} ms.`, true];
    case 'backoff': return ['BACKOFF', `Waiting ${ev.delayMs} ms (${ev.source === 'retry-after' ? "the provider's retry-after" : 'exponential backoff with jitter'}) before trying <code>${ev.provider}</code> again.`];
    case 'circuit': return ['CIRCUIT', `<code>${ev.provider}</code> circuit ${ev.from} to <b>${ev.to}</b>.`, ev.to === 'open'];
    case 'skip': return ['SKIP', `<code>${ev.provider}/${ev.model}</code> skipped: circuit open${ev.reopensInMs ? `, next probe in ${Math.ceil(ev.reopensInMs / 1000)} s` : ''}. Nothing was sent.`, true];
    case 'restore': return ['RESTORE', 'Emails and phone numbers put back in the reply. Cards and IBANs never are.'];
    case 'done': return ['DONE', ev.source === 'cache' ? 'Served from cache.' : `Answered by <code>${ev.source}</code> for ${eur(ev.costEur, 5)}.`];
    case 'error': return ['BLOCKED', esc(ev.message), true];
    default: return [ev.kind.toUpperCase(), esc(JSON.stringify(ev))];
  }
}
function renderTrace() {
  const box = $('trace');
  const item = state.traces.get(state.selected);
  if (!item) {
    $('trace-title').textContent = '';
    box.innerHTML = `<div class="empty"><p><b>No request yet.</b> Type a prompt above and press <b>Send request</b>.</p>
      <p>Then try <b>Send a card number and a phone</b> to watch redaction, <b>Exceed the sales budget</b> to see a hard block, or tick <b>provider-a down</b> and send a few requests to see the circuit open.</p></div>`;
    return;
  }
  const { trace, res } = item;
  $('trace-title').textContent = `${res.entry.id} · ${TEAMS[item.team].label}, tier ${item.tier} · ${clockLabel(item.at)}`;
  const lines = trace.map((ev, i) => {
    const [k, d, bad] = traceLine(ev);
    return `<li class="${bad ? 'bad' : ''}" style="--i:${i}"><span class="t">+${ev.t} ms</span><span class="k">${k}</span><span class="d">${d}</span></li>`;
  }).join('');
  let verdict;
  if (res.ok) {
    const g = res.body.gateway;
    verdict = `<div class="verdict"><div><b>${res.status} OK</b> · ${g.route.provider}/${g.route.model} · ${g.attempts} attempt${g.attempts === 1 ? '' : 's'} · ${res.entry.latencyMs} ms · ${eur(res.entry.costEur, 5)}${g.cache !== 'miss' ? ' · cache ' + g.cache : ''}</div>
      <div class="reply">${esc(res.body.choices[0].message.content)}</div></div>`;
  } else {
    verdict = `<div class="verdict bad"><div><b>${res.status} ${esc(res.body.error.code)}</b> · no provider was charged</div><div>${esc(res.body.error.message)}</div></div>`;
  }
  box.innerHTML = `<ol class="trace">${lines}</ol>${verdict}`;
}

/* ---------- dashboard ---------- */
function renderSpend(agg, snap) {
  const total = agg.requests;
  $('kpis').innerHTML = total
    ? `<span><b>${total}</b> request${total === 1 ? "" : "s"}</span><span><b>${agg.cacheHits}</b> from cache (${(agg.cacheHitRate * 100).toFixed(1)}%)</span><span><b>${Object.values(agg.redactions).reduce((a, b) => a + b, 0)}</b> items redacted</span><span><b>${agg.blocked}</b> blocked</span><span><b>${agg.errors}</b> error${agg.errors === 1 ? '' : 's'} seen by apps</span>`
    : `<span>No traffic yet. Send a request or press <b>Replay a day</b>.</span>`;
  $('spend').innerHTML = Object.entries(TEAMS).map(([id, t]) => {
    const b = snap.budgets[id];
    const pct = Math.min(100, (b.spentEur / b.capEur) * 100);
    const a = agg.byTeam[id] ?? { blocked: 0 };
    return `<div class="line"><span class="name">${t.label}</span>
      <div class="track ${pct >= 85 ? 'hot' : ''}" role="img" aria-label="${t.label} has spent ${pct.toFixed(0)}% of its daily budget"><i style="width:${pct}%"></i></div>
      <span class="nums">${eur(b.spentEur)} <s>of ${eur(b.capEur, 2)}</s></span>
      ${a.blocked ? `<span class="blk">${a.blocked} request${a.blocked > 1 ? 's' : ''} blocked by budget or rate limit</span>` : ''}</div>`;
  }).join('');
}
function renderHealth(agg, snap) {
  const { sim, gateway } = state.env;
  const recent = {};
  for (const e of gateway.audit.entries) for (const a of e.attempts) (recent[a.provider] ??= []).push(a.outcome);
  $('health').innerHTML = Object.keys(sim.providers).map((id) => {
    const br = snap.breakers[id];
    const ticks = (recent[id] ?? []).slice(-40);
    const strip = ticks.length ? ticks.map((o) => `<i class="${o === 'ok' ? '' : o === 'http_429' ? 'r' : 'e'}" title="${o}"></i>`).join('') : '<span class="none">no attempts yet</span>';
    const p = agg.byProvider[id] ?? { attempts: 0, errors: 0 };
    const f = sim.faults[id];
    const tags = [f.down ? 'DOWN injected' : '', f.extraLatencyMs ? `+${f.extraLatencyMs} ms injected` : ''].filter(Boolean).map((x) => `<span class="tag">${x}</span>`).join(' · ');
    const models = MODELS.filter((m) => m.provider === id).map((m) => `${m.id} q${m.quality}`).join(', ');
    return `<div class="prov"><span class="n">${id}</span><div class="strip">${strip}</div>
      <span class="pill ${br.state}">${br.state}${br.state === 'open' ? ` ${Math.ceil(br.reopensInMs / 1000)}s` : ''}</span>
      <span class="meta">${models} · ${p.attempts} attempts, ${p.attempts ? ((p.errors / p.attempts) * 100).toFixed(0) : 0}% failed ${tags ? '· ' + tags : ''}</span></div>`;
  }).join('');
}
function renderHist(agg) {
  const W = 560, H = 176, padL = 6, padB = 28, padT = 22;
  const { counts, edges } = agg.latency;
  const max = Math.max(1, ...counts);
  if (!agg.served) { $('hist').innerHTML = '<div class="empty" style="padding:6px 0">The histogram fills in as requests are answered.</div>'; $('lat-sub').textContent = ''; return; }
  $('lat-sub').textContent = `p50 ${agg.latency.p50} ms · p95 ${agg.latency.p95} ms`;
  const bw = (W - padL * 2) / counts.length;
  const x = (ms) => {
    const i = edges.findIndex((e, k) => ms >= e && (edges[k + 1] == null || ms < edges[k + 1]));
    const lo = edges[i], hi = edges[i + 1] ?? lo * 1.5;
    return padL + bw * (i + (ms - lo) / (hi - lo));
  };
  const bars = counts.map((c, i) => {
    const h = (c / max) * (H - padT - padB);
    const label = edges[i + 1] == null ? `${edges[i] / 1000}s+` : edges[i] >= 1000 ? `${edges[i] / 1000}s` : String(edges[i]);
    return `<rect x="${padL + i * bw + 2}" y="${H - padB - h}" width="${bw - 4}" height="${Math.max(h, c ? 1 : 0)}" fill="var(--ok)" opacity=".85"><title>${c} requests ${edges[i]}${edges[i + 1] == null ? '+' : ' to ' + edges[i + 1]} ms</title></rect>
      ${c ? `<text x="${padL + i * bw + bw / 2}" y="${H - padB - h - 4}" text-anchor="middle">${c}</text>` : ''}
      <text x="${padL + i * bw}" y="${H - 10}" text-anchor="middle">${label}</text>`;
  }).join('');
  const marker = (ms, name, dy) => `<line x1="${x(ms)}" x2="${x(ms)}" y1="${padT - 4}" y2="${H - padB}" stroke="var(--accent)" stroke-width="1.5" stroke-dasharray="3 3"/>
    <text x="${x(ms) + 4}" y="${padT - 10 + dy}" style="fill:var(--accent);font-weight:600">${name} ${ms} ms</text>`;
  $('hist').innerHTML = `<svg class="hist" viewBox="0 0 ${W} ${H}" role="img" aria-label="Latency histogram, p50 ${agg.latency.p50} ms, p95 ${agg.latency.p95} ms">
    <line x1="${padL}" x2="${W - padL}" y1="${H - padB}" y2="${H - padB}" stroke="var(--ink)"/>${bars}${marker(agg.latency.p50, 'p50', 0)}${marker(agg.latency.p95, 'p95', 0)}
    </svg>`;
}
function renderRecent() {
  const rows = state.env.gateway.audit.entries.slice(-10).reverse();
  if (!rows.length) { $('recent').innerHTML = '<div class="empty"><p>Requests will be listed here with the route, attempts, latency and cost.</p></div>'; return; }
  $('recent').innerHTML = `<table><thead><tr><th>time</th><th>team</th><th>route</th><th class="num">tries</th><th class="num">ms</th><th class="num">EUR</th><th class="hide-s">cache</th><th class="num hide-s">PII</th></tr></thead><tbody>${rows.map((e) => {
    const bad = e.status !== 'ok';
    const route = bad ? e.errorCode : `${e.route.provider === 'cache' ? 'cache' : e.route.provider.replace('provider-', 'p-') + '/' + e.route.model}`;
    const pii = Object.values(e.redactions).reduce((a, b) => a + b, 0);
    return `<tr class="pick ${state.selected === e.id ? 'sel' : ''}" data-id="${e.id}" tabindex="0"><td>${clockLabel(e.ts)}</td><td>${e.team}</td><td class="${bad ? 'bad' : ''}">${esc(route)}</td><td class="num">${e.attempts.length}</td><td class="num">${e.latencyMs}</td><td class="num">${e.costEur ? e.costEur.toFixed(5) : '0'}</td><td class="hide-s">${e.cache}</td><td class="num hide-s">${pii || ''}</td></tr>`;
  }).join('')}</tbody></table>`;
}
function render() {
  const { gateway, clock } = state.env;
  const snap = gateway.snapshot();
  const agg = aggregate(gateway.audit.entries, { teams: Object.keys(TEAMS), providers: Object.keys(gateway.providers) });
  renderTrace(); renderSpend(agg, snap); renderHealth(agg, snap); renderHist(agg); renderRecent();
  $('clock').textContent = `console clock ${clockLabel(clock.now())} UTC`;
}

/* ---------- measured panel ---------- */
const fmt = {
  eur: (v) => `€${v.toFixed(2)}`, eur4: (v) => `€${v.toFixed(3)}`, ms: (v) => `${Math.round(v).toLocaleString('en')} ms`, pct: (v) => `${v}%`, n: (v) => v.toLocaleString('en'),
};
function renderMeasured() {
  const r = state.results;
  if (!r) { $('measured').innerHTML = '<div class="empty">docs/results.json could not be loaded. Run <span class="mono">npm run benchmark</span>.</div>'; return; }
  const c = r.runs['direct-provider-c'], a = r.runs['direct-provider-a'], g = r.runs.gateway, t = r.runs['gateway-tight-budgets'];
  $('meas-sub').textContent = `${r.requests.toLocaleString('en')} requests, seed ${r.seed}`;
  const rows = [
    ['Total cost', 'totalCostEur', fmt.eur], ['Cost per 1,000 answered', 'costPer1000ServedEur', fmt.eur4], ['Latency p50', 'p50Ms', fmt.ms], ['Latency p95', 'p95Ms', fmt.ms],
    ['Errors seen by the apps', 'errorRatePct', fmt.pct], ['Cache hit rate', 'cacheHitRatePct', fmt.pct],
    ['Personal data items sent to providers', 'piiItemsSentUpstream', fmt.n], ['Answered by a model below the requested quality', 'answeredBelowRequestedQuality', fmt.n],
  ];
  $('measured').innerHTML = `<table><thead><tr><th>Metric</th><th class="num">Direct to provider-c</th><th class="num">Direct to provider-a</th><th class="num">Through the gateway</th></tr></thead><tbody>${rows.map(([name, key, f]) =>
    `<tr><td>${name}</td><td class="num">${f(c[key])}</td><td class="num">${f(a[key])}</td><td class="num win">${f(g[key])}</td></tr>`).join('')}
    <tr><td>With tight budgets (${Object.entries(t.capsEur).map(([k, v]) => `${k} €${v}`).join(', ')})</td><td class="num" colspan="3">${t.blockedByBudget} requests hard-blocked, total spend ${fmt.eur(t.totalCostEur)}, every team within its cap: ${t.everyTeamWithinCap ? 'yes' : 'NO'}</td></tr></tbody></table>`;
  $('meas-note').innerHTML = `Same seeded day for all runs: ${r.duplicatesInTraffic.exact} exact repeats, ${r.duplicatesInTraffic.near} near-repeats, ${r.duplicatesInTraffic.withPii} prompts with personal data, and one bad spell per provider (provider-a down 10:00 to 11:30, provider-b slow and flaky 14:00 to 14:45, provider-c slow and flaky 15:30 to 16:00). Direct runs use one provider, no retries, no cache, no redaction. Errors left in the gateway run are tier-3 requests during provider-c's bad spell: it is the only model that meets that tier. Providers are simulated; the latencies, error rates and prices are invented inputs, so read the numbers as a demonstration of the mechanism, not a prediction.`;
}
function checkMatch(summary) {
  const g = state.results?.runs.gateway;
  const el = $('match');
  if (!g) return;
  const same = g.totalCostEur === summary.totalCostEur && g.p95Ms === summary.p95Ms && g.errors === summary.errors && g.cacheHits === summary.cacheHits;
  el.hidden = false;
  el.innerHTML = same
    ? `Browser replay matches the benchmark exactly: cost ${fmt.eur4(summary.totalCostEur)}, p95 ${fmt.ms(summary.p95Ms)}, ${summary.errors} errors, ${summary.cacheHits} cache hits. Same code, same seed.`
    : `Browser replay: cost ${fmt.eur4(summary.totalCostEur)}, p95 ${fmt.ms(summary.p95Ms)}, ${summary.errors} errors, ${summary.cacheHits} cache hits (faults or manual requests changed the run, so it differs from the benchmark).`;
}

/* ---------- actions ---------- */
async function replay({ withIncidents = $('r-outage').checked, animate = !instant } = {}) {
  if (!state.traffic) return;
  setBusy(true);
  const faultsOn = $('f-a-down').checked || $('f-b-slow').checked;
  state.env = buildEnv(withIncidents ? DAY_INCIDENTS : [], 0);
  applyFaults();
  state.traces.clear(); state.selected = null;
  const requests = generateDay(state.traffic, { seed: SEED, count: 1500 });
  const { gateway, clock } = state.env;
  await replayDay({
    client: gateway, requests, clock, progressEvery: animate ? 25 : 1e9,
    onProgress: async (done, total, last) => {
      $('prog').style.width = `${(done / total) * 100}%`;
      state.traces.set(last.entry.id, { trace: last.trace, res: last, team: last.entry.team, tier: last.entry.tier, at: last.entry.ts });
      state.selected = last.entry.id;
      render();
      if (animate) await new Promise((r) => requestAnimationFrame(r));
    },
  });
  render();
  const entries = gateway.audit.entries;
  const summary = summarise(entries, { providers: Object.keys(gateway.providers) });
  if (withIncidents && !faultsOn) checkMatch(summary);
  else { $('match').hidden = false; $('match').textContent = `Browser replay: cost ${fmt.eur4(summary.totalCostEur)}, p95 ${fmt.ms(summary.p95Ms)}, ${summary.errors} errors seen by apps, ${summary.cacheHits} cache hits${withIncidents ? '' : ', no provider incidents'}.`; }
  state.manualTouched = false;
  setBusy(false);
  $('prog').style.width = '0';
}
function applyFaults() {
  const { faults } = state.env.sim;
  faults['provider-a'].down = $('f-a-down').checked;
  faults['provider-b'].extraLatencyMs = $('f-b-slow').checked ? 1500 : 0;
}
function reset() {
  state.env = buildEnv();
  state.traces.clear(); state.selected = null; $('match').hidden = true;
  $('f-a-down').checked = false; $('f-b-slow').checked = false;
  render();
}
function nearlySpendSales() {
  const b = state.env.gateway.ledger.snapshot().sales;
  state.env.gateway.ledger.setSpentEur('sales', b.capEur - 0.0004);
  render();
}
const CARD_PROMPT = 'Customer Elira Hoxha (elira.hoxha@example.com, +355 69 555 0142) pasted her card 4111 1111 1111 1111 into the chat while paying for order VF-482913. Write a short reply telling her not to share card numbers and confirm we will call her back.';
async function breakCard() { setForm({ team: 'support', tier: 1, prompt: CARD_PROMPT }); await send(); }
async function breakBudget() {
  setForm({ team: 'sales', tier: 2, prompt: SAMPLES.sales[0] });
  nearlySpendSales();
  await send();
}
async function breakBurst() {
  setForm({ team: 'ops', tier: 1 });
  const base = 'Extract container id, port and ETA from this note and return JSON. Note: VELU';
  let last;
  for (let i = 0; i < 45; i++) last = await send({ team: 'ops', tier: 1, prompt: `${base}${4821000 + i * 17} discharged at Durres, ETA ${8 + (i % 12)}:${String(i * 7 % 60).padStart(2, '0')}.`, show: false, advance: false });
  state.selected = last.entry.id; render();
}
async function outage() {
  $('f-a-down').checked = true; applyFaults();
  setForm({ team: 'support', tier: 1 });
  let last;
  for (let i = 0; i < 3; i++) last = await send({ team: 'support', tier: 1, prompt: `Classify this customer message as one of: delay, damage, invoice. Message: parcel VF-48${i}913 has not arrived`, show: false });
  state.selected = last.entry.id; render();
}

const SCENARIOS = {
  day: () => replay({ withIncidents: true, animate: false }),
  card: breakCard, budget: breakBudget, burst: breakBurst, outage,
  slow: async () => { $('f-b-slow').checked = true; applyFaults(); },
  send: () => send(),
};

async function init() {
  buildTeams(); tierHint();
  state.env = buildEnv();
  setForm({ prompt: SAMPLES.support[0] });
  $('tier2').checked = true; tierHint();
  document.querySelectorAll('input[name=tier]').forEach((el) => el.addEventListener('change', tierHint));
  $('send').onclick = () => send();
  $('sample').onclick = () => { const list = SAMPLES[state.team]; $('prompt').value = list[sampleIdx++ % list.length]; };
  $('f-a-down').onchange = applyFaults; $('f-b-slow').onchange = applyFaults;
  $('f-sales').onclick = nearlySpendSales;
  $('reset').onclick = reset;
  $('b-card').onclick = async () => { setBusy(true); await breakCard(); setBusy(false); };
  $('b-budget').onclick = async () => { setBusy(true); await breakBudget(); setBusy(false); };
  $('b-burst').onclick = async () => { setBusy(true); await breakBurst(); setBusy(false); };
  $('replay').onclick = () => replay();
  $('recent').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-id]'); if (tr && state.traces.has(tr.dataset.id)) { state.selected = tr.dataset.id; render(); } });
  $('recent').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.click?.(); });
  render();

  const [traffic, results] = await Promise.all([
    fetch('data/traffic.json').then((r) => r.json()).catch(() => null),
    fetch('docs/results.json').then((r) => r.json()).catch(() => null),
  ]);
  state.traffic = traffic; state.results = results;
  renderMeasured();
  if (!traffic) $('replay').disabled = true;

  for (const name of (params.get('run') ?? '').split(',').filter(Boolean)) {
    const fn = SCENARIOS[name];
    if (fn) { setBusy(true); await fn(); setBusy(false); }
  }
  document.documentElement.dataset.ready = '1';
}
init();
