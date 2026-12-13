// The card an MCP Apps host draws beside every tool's answer, inlined into card.view.html at build time. See docs/mcp.md.

import { formatClock, formatCompleted, formatDistance, formatDuration, formatPace, formatSport, plannedSummary, sportIcon } from '../client/format';
import { fromKey, longDate, relativeDate } from '../client/dates';
import { VIEW_KEY, type CardNote, type CardWorkout, type StepRow, type View } from './types';

type ViewOf<K extends View['kind']> = Extract<View, { kind: K }>;
type ToolResult = { isError?: boolean; content?: Array<{ text?: string }>; _meta?: Record<string, unknown> };
type Message = { jsonrpc?: string; id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };

const PROTOCOL_VERSION = '2026-01-26';
const APP_NAME = 'WorkoutsMCP';
const root = document.getElementById('root')!;

// ---- JSON-RPC over postMessage, to the host that embedded us ----

let nextId = 1;
const pending = new Map<number | string, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
const send = (message: Message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
const request = (method: string, params: unknown) =>
  new Promise<unknown>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
const notify = (method: string, params: unknown = {}) => send({ method, params });
const openLink = (url: string) => void request('ui/open-link', { url }).catch(() => {});

window.addEventListener('message', (event: MessageEvent<Message>) => {
  if (event.source !== window.parent) return;
  const message = event.data;
  if (!message || message.jsonrpc !== '2.0') return;

  if (message.method === undefined && message.id !== undefined && pending.has(message.id)) {
    const waiting = pending.get(message.id)!;
    pending.delete(message.id);
    return message.error ? waiting.reject(message.error) : waiting.resolve(message.result);
  }
  switch (message.method) {
    case 'ui/notifications/tool-result':
      return render(message.params as ToolResult);
    case 'ui/notifications/host-context-changed':
      return applyContext(message.params as HostContext);
    case 'ui/resource-teardown':
      return send({ id: message.id, result: {} });
    default:
      // A request we do not serve still gets an answer, so the host is not left waiting.
      if (message.id !== undefined && message.method) {
        send({ id: message.id, error: { code: -32601, message: `unsupported: ${message.method}` } });
      }
  }
});

type HostContext = { theme?: string; styles?: { variables?: Record<string, string | undefined> } };

function applyContext(context: HostContext | undefined) {
  if (!context) return;
  if (context.theme) document.documentElement.dataset.theme = context.theme;
  for (const [name, value] of Object.entries(context.styles?.variables ?? {})) {
    if (value) document.documentElement.style.setProperty(name, value);
  }
}

// ---- Building blocks ----

const STEP_ICON: Record<string, string> = { warmup: '🔥', cooldown: '🧊', rest: '💤', recovery: '💤', interval: '⚡' };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string | number | null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const dot = (...parts: Array<string | null | undefined | false>) => parts.filter(Boolean).join(' · ');
const day = (key: string) => longDate(fromKey(key));
const span = (from?: string, to?: string) => (!from ? '' : to && to !== from ? `${day(from)} – ${day(to)}` : day(from));
const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);
const maybe = <T>(value: T | null | undefined, format: (value: T) => string) =>
  value === null || value === undefined ? '' : format(value);

function shell(title: string, sub?: string) {
  const card = el('article', 'card');
  card.append(el('h1', '', title));
  if (sub) card.append(el('p', 'sub', sub));
  return card;
}

/** Secondary links first, then the one that always opens the app. */
function actions(card: HTMLElement, openUrl: string, extra: Array<[string, string]> = []) {
  const bar = el('div', 'actions');
  for (const [label, url] of extra) {
    const button = el('button', 'secondary', label);
    button.addEventListener('click', () => openLink(url));
    bar.append(button);
  }
  const open = el('button', 'primary', `Open in ${APP_NAME}`);
  open.addEventListener('click', () => openLink(openUrl));
  bar.append(open);
  card.append(bar);
  return card;
}

function row(badge: string, name: string, detail?: string, end?: string) {
  const item = el('li', 'row');
  item.append(el('span', 'badge', badge));
  const body = el('div', 'grow');
  body.append(el('div', 'name ellipsis', name));
  if (detail) body.append(el('div', 'detail', detail));
  item.append(body);
  if (end) item.append(el('div', 'end', end));
  return item;
}

// ---- Workouts ----

function stepList(rows: StepRow[], sport: string, className = 'steps') {
  const list = el('ul', className);
  for (const step of rows) {
    const item = el('li');
    if (step.kind === 'repeat') {
      item.append(el('div', 'group-head', `${step.times} × repeat`));
      item.append(stepList(step.rows, sport, 'steps group'));
    } else {
      item.className = 'step';
      item.append(el('span', 'badge', STEP_ICON[step.intensity] ?? sportIcon(sport)));
      const body = el('div');
      body.append(el('div', 'name', capitalise(step.label)));
      body.append(el('div', 'detail', dot(step.duration, ...step.targets)));
      item.append(body);
    }
    list.append(item);
  }
  return list;
}

function workoutCard(workout: CardWorkout) {
  const card = shell(
    `${sportIcon(workout.sport)} ${workout.name}`,
    dot(relativeDate(workout.date), formatSport(workout), plannedSummary(workout.planned), ...(workout.tags ?? [])),
  );
  if (workout.completed_at) card.append(el('span', 'pill done', `✓ Done ${formatCompleted(workout.completed_at)}`));
  card.append(stepList(workout.rows, workout.sport));
  if (workout.notes) card.append(el('p', 'notes', workout.notes));
  if (workout.comment) card.append(el('blockquote', 'comment', workout.comment));
  return actions(card, workout.url);
}

function workoutRow(workout: CardWorkout) {
  const item = row(
    workout.completed_at ? '✓' : sportIcon(workout.sport),
    workout.name,
    dot(formatSport(workout), plannedSummary(workout.planned)),
    day(workout.date),
  );
  item.classList.add('link');
  item.addEventListener('click', () => openLink(workout.url));
  return item;
}

const noteRow = (note: CardNote) => row('📝', note.text ?? '', span(note.date, note.end_date));

function workouts(view: ViewOf<'workouts'>) {
  const list = view.workouts;
  // One workout, or the two a day may hold: in full. A range: a row each.
  if (list.length && list.length <= 2 && !view.notes) return list.map(workoutCard);

  const sub = list.length
    ? dot(`${list.length} workout${list.length === 1 ? '' : 's'}`, span(list[0].date, list[list.length - 1].date))
    : 'Nothing planned in this range';
  const card = shell('Planned workouts', sub);
  if (view.message) card.append(el('span', 'pill info', view.message));
  const rows = el('ul', 'rows');
  rows.append(...list.map(workoutRow), ...(view.notes ?? []).map(noteRow));
  if (rows.childElementCount) card.append(rows);
  return actions(card, view.open_url);
}

function deleted(view: ViewOf<'deleted'>) {
  const w = view.workout;
  const card = shell(`${sportIcon(w.sport)} ${w.name}`, dot(relativeDate(w.date), w.sport));
  card.append(el('span', 'pill gone', 'Deleted'));
  return actions(card, view.open_url);
}

function note(view: ViewOf<'note'>) {
  if (view.deleted) return actions(shell('📝 Note deleted'), view.open_url);
  const card = shell('📝 Note', span(view.note.date, view.note.end_date));
  card.append(el('p', 'notes', view.note.text));
  return actions(card, view.open_url);
}

function file(view: ViewOf<'file'>) {
  const w = view.workout;
  const card = shell(`${sportIcon(w.sport)} ${w.name}`, dot(relativeDate(w.date), 'Garmin FIT workout'));
  const rows = el('ul', 'rows');
  rows.append(row('📄', view.filename, size(view.bytes)));
  card.append(rows);
  return actions(card, view.open_url);
}

// ---- Stats ----

type Session = Partial<Record<
  'distance_m' | 'moving_s' | 'timer_s' | 'avg_pace_s_km' | 'avg_hr' | 'max_hr' | 'avg_power_w' |
  'normalized_power_w' | 'avg_cadence' | 'total_ascent_m' | 'calories', number | null>> & { indoor?: boolean };
type LeanLap = {
  index: number; role?: string; rep_number?: number; planned_step_name?: string;
  duration_s?: number; distance_m?: number; avg_pace_s_km?: number; avg_hr?: number; avg_power_w?: number;
};
type Stats = { platform?: string; session?: Session | null; laps?: LeanLap[]; comment?: string | null };

function tile(value: string, label: string) {
  if (!value) return null;
  const node = el('div', 'tile');
  node.append(el('div', 'value', value), el('div', 'label', label));
  return node;
}

function stats(view: ViewOf<'stats'>) {
  const s = view.stats as Stats;
  const session = s.session ?? {};
  const w = view.workout;
  const card = shell(
    w ? `${sportIcon(w.sport)} ${w.name}` : 'Recorded session',
    dot(w && relativeDate(w.date), session.indoor && 'indoor', s.platform && `from ${s.platform}`),
  );

  const round = (unit: string) => (value: number) => `${Math.round(value)}${unit}`;
  const tiles = [
    tile(maybe(session.distance_m, formatDistance), 'Distance'),
    tile(maybe(session.moving_s ?? session.timer_s, formatDuration), 'Moving time'),
    tile(maybe(session.avg_pace_s_km, formatPace), 'Avg pace'),
    tile(maybe(session.avg_hr, round(' bpm')), 'Avg HR'),
    tile(maybe(session.max_hr, round(' bpm')), 'Max HR'),
    tile(maybe(session.avg_power_w, round(' W')), 'Avg power'),
    tile(maybe(session.normalized_power_w, round(' W')), 'Normalized'),
    tile(maybe(session.avg_cadence, round('')), 'Cadence'),
    tile(maybe(session.total_ascent_m, round(' m')), 'Ascent'),
    tile(maybe(session.calories, round('')), 'Calories'),
  ].filter((node): node is HTMLDivElement => node !== null);
  if (tiles.length) {
    const grid = el('div', 'tiles');
    grid.append(...tiles);
    card.append(grid);
  }

  const laps = s.laps ?? [];
  if (laps.length) {
    const columns: Array<[string, (lap: LeanLap) => string]> = [
      ['Lap', (lap) => dot(`${lap.index + 1} ${capitalise(lap.planned_step_name ?? lap.role ?? '')}`.trim(), lap.rep_number ? `#${lap.rep_number}` : null)],
      ['Time', (lap) => maybe(lap.duration_s, formatClock)],
      ['Dist', (lap) => maybe(lap.distance_m, formatDistance)],
      ['Pace', (lap) => maybe(lap.avg_pace_s_km, formatPace)],
      ['HR', (lap) => maybe(lap.avg_hr, round(''))],
      ['Power', (lap) => maybe(lap.avg_power_w, round(' W'))],
    ];
    // A column nothing filled in is left out, so a ride shows no pace and a run no power.
    const shown = columns.filter(([, cell], i) => i < 3 || laps.some((lap) => cell(lap)));
    const table = el('table');
    const head = el('tr');
    head.append(...shown.map(([label]) => el('th', '', label)));
    table.append(head);
    for (const lap of laps) {
      const tr = el('tr');
      tr.append(...shown.map(([, cell]) => el('td', '', cell(lap))));
      table.append(tr);
    }
    const wrap = el('div', 'table-wrap');
    wrap.append(table);
    card.append(wrap);
  }
  if (s.comment) card.append(el('blockquote', 'comment', s.comment));
  return actions(card, view.open_url);
}

// ---- Documents: a small Markdown reader, building nodes rather than HTML ----

function inline(text: string, into: HTMLElement) {
  let at = 0;
  for (const match of text.matchAll(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g)) {
    const index = match.index ?? 0;
    if (index > at) into.append(text.slice(at, index));
    const token = match[0];
    if (token.startsWith('**')) into.append(el('strong', '', token.slice(2, -2)));
    else if (token.startsWith('`')) into.append(el('code', '', token.slice(1, -1)));
    else into.append(el('em', '', token.slice(1, -1)));
    at = index + token.length;
  }
  if (at < text.length) into.append(text.slice(at));
  return into;
}

function markdown(source: string) {
  const doc = el('div', 'doc');
  const lines = source.replace(/\r/g, '').split('\n');
  let paragraph: string[] = [];
  let list: HTMLUListElement | HTMLOListElement | null = null;
  const flush = () => {
    if (paragraph.length) doc.append(inline(paragraph.join(' '), el('p')));
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      flush();
      list = null;
      const code: string[] = [];
      while (++i < lines.length && !lines[i].startsWith('```')) code.push(lines[i]);
      doc.append(el('pre', '', code.join('\n')));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^\s*(?:([-*+])|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      list = null;
      const level = Math.min(4, heading[1].length + 1) as 2 | 3 | 4;
      doc.append(inline(heading[2], el(`h${level}`)));
    } else if (item) {
      flush();
      const tag = item[1] ? 'ul' : 'ol';
      if (!list || list.tagName.toLowerCase() !== tag) doc.append((list = el(tag)));
      list.append(inline(item[2], el('li')));
    } else if (!line.trim()) {
      flush();
      list = null;
    } else {
      list = null;
      paragraph.push(line.trim());
    }
  }
  flush();
  return doc;
}

function documentCard(view: ViewOf<'document'>) {
  const card = shell(`📄 ${view.title}`, view.purpose);
  if (view.saved) card.append(el('span', 'pill done', '✓ Saved'));
  if (!view.markdown?.trim()) {
    card.append(el('p', 'notes', 'Not written yet.'));
    return actions(card, view.open_url);
  }
  // A document that opens by repeating the card's title says it once.
  const opening = /^#\s+(.*)\n?/.exec(view.markdown);
  const doc = markdown(opening && opening[1].trim() === view.title ? view.markdown.slice(opening[0].length) : view.markdown);
  card.append(doc);
  // Measured once drawn: only a long one is clipped behind a toggle.
  requestAnimationFrame(() => {
    if (doc.scrollHeight <= 380) return;
    doc.classList.add('clipped');
    const more = el('button', 'text', 'Show more');
    more.addEventListener('click', () => {
      more.textContent = doc.classList.toggle('clipped') ? 'Show more' : 'Show less';
    });
    doc.after(more);
  });
  return actions(card, view.open_url);
}

// ---- Recordings ----

type Listing = {
  platform?: string; from?: string; to?: string; count?: number; note?: string; download_url?: string | null;
  sessions?: Array<{ name: string; date: string; sport: string | null; activity_type: string | null; distance_m: number | null; moving_time_s: number | null }>;
};

function recordings(view: ViewOf<'recordings'>) {
  const listing = view.listing as Listing;
  const sessions = listing.sessions ?? [];
  const card = shell(
    'Recorded workouts',
    dot(`${listing.count ?? sessions.length} from ${listing.platform ?? 'your platform'}`, span(listing.from, listing.to)),
  );
  const rows = el('ul', 'rows');
  for (const s of sessions) {
    rows.append(row(
      sportIcon(s.sport ?? 'generic'),
      s.name,
      dot(maybe(s.distance_m, formatDistance), maybe(s.moving_time_s, formatDuration), s.activity_type),
      day(s.date),
    ));
  }
  if (rows.childElementCount) card.append(rows);
  if (listing.note) card.append(el('p', 'notes', listing.note));
  return actions(card, view.open_url, listing.download_url ? [['.zip', listing.download_url]] : []);
}

// ---- Routes: the line drawn to scale, without tiles (nothing may be fetched) ----

type Route = {
  name?: string; sport?: string; distance_m?: number; waypoints?: unknown[]; warnings?: string[];
  turns?: Array<{ turn: string; road: string; distance_m: number }>; source?: string; gpx_url?: string;
};
const MAX_TURNS = 12;
const SVG = 'http://www.w3.org/2000/svg';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

function routeMap(points: Array<[number, number]>) {
  const map = svg('svg', { class: 'map', preserveAspectRatio: 'xMidYMid meet' });
  if (points.length < 2) return map;
  // Longitude shrinks with latitude; scaling by its cosine keeps the shape true.
  const xScale = Math.cos((points.reduce((sum, [lat]) => sum + lat, 0) / points.length) * (Math.PI / 180));
  const xy = points.map(([lat, lon]) => [lon * xScale, -lat]);
  const xs = xy.map(([x]) => x);
  const ys = xy.map(([, y]) => y);
  const [minX, minY] = [Math.min(...xs), Math.min(...ys)];
  const extent = Math.max(Math.max(...xs) - minX, Math.max(...ys) - minY, 1e-6);
  const pad = extent * 0.08;
  map.setAttribute('viewBox', `${minX - pad} ${minY - pad} ${Math.max(...xs) - minX + 2 * pad} ${Math.max(...ys) - minY + 2 * pad}`);
  map.append(svg('polyline', {
    points: xy.map((p) => p.join(',')).join(' '),
    fill: 'none',
    stroke: 'var(--accent)',
    'stroke-width': 3,
    'vector-effect': 'non-scaling-stroke',
    'stroke-linejoin': 'round',
    'stroke-linecap': 'round',
  }));
  for (const [at, fill] of [[0, 'var(--done)'], [xy.length - 1, 'var(--danger)']] as const) {
    map.append(svg('circle', { cx: xy[at][0], cy: xy[at][1], r: (extent + 2 * pad) / 60, fill }));
  }
  return map;
}

function route(view: ViewOf<'route'>) {
  const r = view.route as Route;
  const card = shell(
    `🗺️ ${r.name ?? 'Route'}`,
    dot(maybe(r.distance_m, formatDistance), r.sport, r.waypoints && `${r.waypoints.length} waypoints`),
  );
  card.append(routeMap(view.points));
  for (const warning of r.warnings ?? []) card.append(el('p', 'warn', `⚠ ${warning}`));
  const turns = r.turns ?? [];
  if (turns.length) {
    const rows = el('ul', 'rows');
    for (const t of turns.slice(0, MAX_TURNS)) {
      const item = el('li', 'row');
      item.append(el('div', 'grow name ellipsis', dot(capitalise(t.turn.replace(/_/g, ' ')), t.road)));
      item.append(el('div', 'end', formatDistance(t.distance_m)));
      rows.append(item);
    }
    if (turns.length > MAX_TURNS) rows.append(el('li', 'row detail', `…and ${turns.length - MAX_TURNS} more`));
    card.append(rows);
  }
  if (r.source) card.append(el('p', 'notes', r.source));
  return actions(card, view.open_url, r.gpx_url ? [['GPX', r.gpx_url]] : []);
}

// ---- Dispatch ----

function draw(view: View): HTMLElement | HTMLElement[] {
  switch (view.kind) {
    case 'workouts': return workouts(view);
    case 'deleted': return deleted(view);
    case 'note': return note(view);
    case 'file': return file(view);
    case 'stats': return stats(view);
    case 'document': return documentCard(view);
    case 'recordings': return recordings(view);
    case 'route': return route(view);
  }
}

function render(result: ToolResult | undefined) {
  root.replaceChildren();
  if (!result) return;
  if (result.isError) {
    const card = shell('Couldn’t do that');
    card.append(el('p', 'notes', result.content?.[0]?.text ?? 'Something went wrong.'));
    root.append(card);
    return;
  }
  const view = result._meta?.[VIEW_KEY] as View | undefined;
  if (!view) {
    root.append(el('p', 'empty', 'Nothing to show.'));
    return;
  }
  const drawn = draw(view);
  root.append(...(Array.isArray(drawn) ? drawn : [drawn]));
}

// ---- Size: the host sizes the frame to what we report ----

let lastHeight = 0;
new ResizeObserver(() => {
  const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
  if (height === lastHeight) return;
  lastHeight = height;
  notify('ui/notifications/size-changed', { height });
}).observe(document.documentElement);

// ---- Handshake ----

request('ui/initialize', {
  protocolVersion: PROTOCOL_VERSION,
  appInfo: { name: 'workoutsmcp-card', version: '1.0.0' },
  appCapabilities: {},
})
  .then((answer) => {
    applyContext((answer as { hostContext?: HostContext } | undefined)?.hostContext);
    notify('ui/notifications/initialized');
  })
  .catch(() => {});
