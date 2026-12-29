import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createDashboardState, groupRows, favoriteKey, favoriteSection, localMidnight, nextLocalMidnight, sessionId } from './dashboard-state.mjs';
import { runSessionSource, mutateSession } from './session-source.mjs';
import { discoverServers, DiscoveryError } from './server-discovery.mjs';
import { startPublisher } from './event-publisher.mjs';
import { createTerminalView } from './terminal-view.mjs';
import { displayWidth } from './terminal-cells.mjs';
import { createWorkReader, track } from './tracked-work.mjs';
import { loadView, loadVolume, saveView, saveVolume } from './view-store.mjs';

const dotColor = { running: 32, finished: 34, idle: 90 };
const clean = value => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
const contextCount = value => {
  if (!Number.isInteger(value) || value <= 0) return '-';
  const places = value < 100 ? 3 : value < 10_000 ? 1 : 0;
  return `${Number((value / 1_000).toFixed(places))}K`;
};
const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/;

// Favorite is a section, not a path. Put it first even if directories were
// manually arranged before the first session was favorited.
// Keep the default alphabetical order until the first move. Retain the slots
// of temporarily absent directories, but skip them when moving a visible block.
export function createGroupOrder(initial) {
  let manual = initial?.length ? [...initial] : undefined;
  let visible = [];
  return {
    snapshot: () => manual?.slice() ?? [],
    arrange(groups) {
      visible = [...groups.keys()].sort();
      if (groups.has(favoriteSection)) {
        visible.splice(visible.indexOf(favoriteSection), 1);
        visible.unshift(favoriteSection);
        if (manual && !manual.includes(favoriteSection)) manual.unshift(favoriteSection);
      }
      if (manual) {
        const known = new Set(manual);
        manual.push(...visible.filter(path => !known.has(path)));
        visible = manual.filter(path => groups.has(path));
      }
      return visible;
    },
    move({ id, delta }) {
      const from = visible.indexOf(id);
      const neighbor = visible[from + delta];
      if (from < 0 || !neighbor) return;
      manual ??= [...visible];
      const i = manual.indexOf(id), j = manual.indexOf(neighbor);
      [manual[i], manual[j]] = [manual[j], manual[i]];
      return true;
    },
  };
}

export function dashboardFrame(rows, { stale, all, color, interactive = false, order = createGroupOrder(), groups = groupRows(rows) }) {
  const dot = status => color ? `\x1b[${dotColor[status]}m●\x1b[0m` : '●';
  let countWidth = 5, longest = 0;
  const lines = [`OpenCode sessions${stale ? ` — STALE (${stale})` : ''}`];
  if (!stale && color) lines.push(`${dot('running')} running   ${dot('finished')} finished   ${dot('idle')} idle`);
  const headerCount = lines.length;
  const items = [];
  for (const path of order.arrange(groups)) {
    items.push({ id: path, header: true, title: path });
    lines.push(color ? `\x1b[90m${path}\x1b[0m` : path);
    for (const { id, title, status, work, contextTokens } of groups.get(path)) {
      const label = clean(title) || '(untitled)';
      const agent = (!all && stale) ? 'unknown' : status;
      const mark = agent === 'unknown' ? '?' : dot(status);
      const jobLabel = work && ['running', 'unknown', 'failure', 'success']
        .filter(key => work[key]).map(key => `${key}${work[key] > 1 ? ` ×${work[key]}` : ''}`).join(', ');
      const count = contextCount(contextTokens);
      const state = !color && agent !== 'unknown' ? ` [${status}]` : '';
      const prefix = work
        ? `[background ${jobLabel}] ${work.running ? `[agent ${agent === 'finished' ? 'idle' : agent}]` : `${mark}${state}`} `
        : `${mark}${state} `;
      const indent = '  ';
      const text = `${indent}${prefix}${label}`;
      const width = interactive ? 0 : displayWidth(text);
      countWidth = Math.max(countWidth, count.length);
      longest = Math.max(longest, width);
      items.push({ id: path === favoriteSection ? favoriteKey(id) : id, title: label,
        canAcknowledge: agent === 'finished' && !work?.running,
        layout: { prefix, title: label, count, indent, width } });
      lines.push(text);
    }
  }
  // Pipes have no viewport: align against the widest label. A TTY lays out
  // the same logical items again at its current width, including on resize.
  items.forEach(({ layout }, index) => {
    if (!layout) return;
    layout.countWidth = countWidth;
    if (!interactive) lines[headerCount + index] += layout.count.padStart(longest - layout.width + 2 + countWidth);
  });
  if (!items.length && !stale) lines.push('No visible sessions');
  return { lines, headerCount, items };
}

export function playCompletionSound(launch = spawn) {
  try {
    const level = loadVolume();
    if (level === 0) return;
    const args = ['/usr/share/sounds/freedesktop/stereo/complete.oga'];
    if (level !== undefined) args.unshift(`--volume=${Math.round(level * 65536 / 100)}`);
    const player = launch('paplay', args, { stdio: 'ignore' });
    player.once('error', () => {});
    player.unref();
  } catch {
    // Audio is optional, including when process creation fails synchronously.
  }
}

export function completionHandler(interactive, publish, playSound) {
  if (!interactive) return publish;
  return event => {
    publish?.(event);
    playSound();
  };
}

const usage = `Usage: dashboard [--legend | --no-legend] [--all | http://127.0.0.1:PORT]
       dashboard volume [0-100]
       dashboard track <session-id> -- <program> [args...]

  --all        Discover local OpenCode servers (default, Linux)
  --legend     Show keyboard shortcuts at the bottom (default)
  --no-legend  Start without the shortcut footer
  -h, --help   Show this help and exit

Press ? to toggle the legend, q to quit. Rename, fork, compact and delete
affect OpenCode itself. Ctrl+D twice deletes a session and its children.`;

export async function runDashboard(args, { discover = discoverServers, playSound = playCompletionSound } = {}) {
  const [command] = args;
  if (args.length === 1 && (command === '-h' || command === '--help')) {
    console.log(usage);
    return 0;
  }
  if (command === 'volume') {
    if (args.length === 1) {
      const level = loadVolume();
      console.log(level === undefined ? 'player default' : `${level}%`);
      return 0;
    }
    const level = Number(args[1]);
    if (args.length !== 2 || !/^\d+$/.test(args[1]) || level > 100) {
      console.error('Usage: dashboard volume [0-100] (whole numbers only)');
      return 2;
    }
    if (!saveVolume(level)) {
      console.error('dashboard: failed to save volume');
      return 1;
    }
    console.log(`${level}%`);
    return 0;
  }
  if (command === 'track') return track(args.slice(1));
  // Only parse view flags here: arguments after `track ... --` belong to the child.
  const targets = args.filter(arg => arg !== '--legend' && arg !== '--no-legend');
  const legend = !args.includes('--no-legend');
  const [input = '--all'] = targets;
  const all = input === '--all';
  const port = loopback.exec(input)?.[1];
  if (targets.length > 1 || (!legend && args.includes('--legend')) ||
      (!all && (!port || Number(port) > 65535))) {
    console.error(usage);
    return 2;
  }
  const publisher = all ? await startPublisher().catch(() => null) : null;
  const readWork = createWorkReader();
  let workHistory = new Map();
  const sources = new Map();
  // Only ids last known active on a departed source (and their ancestry) are
  // retained. Its absence is not evidence that these sessions completed.
  const departed = new Map();
  let baseline = localMidnight(Date.now());
  let hasView = false;
  let warning = '';
  let stale = 'connecting';
  const color = Boolean(process.stdout.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env));
  const terminal = createTerminalView({
    legend,
    onVisible(keys) {
      for (const id of new Set(keys.map(sessionId))) ownerOf(id)?.view.contextTokens(id);
    },
    onAction(action) {
      if (['rename', 'delete', 'compact', 'fork'].includes(action.type)) return changeSession(action);
      if (action.type === 'acknowledge' && !all && stale) return;
      if (action.type === 'move') {
        if (!order.move(action)) return;
      } else {
        if (action.type === 'reset') order = createGroupOrder();
        dashboard.action(action);
      }
      if (['move', 'move-session', 'favorite', 'reset', 'hide'].includes(action.type)) persist();
      render();
    },
  });
  const saved = terminal.interactive ? loadView() : {};
  const dashboard = createDashboardState(completionHandler(terminal.interactive, publisher?.publish, playSound), saved);
  let order = createGroupOrder(saved.order);
  let unsaved = false;
  const pending = new Set();
  let notice = '', noticeTimer;
  function persist() {
    unsaved = !saveView({ order: order.snapshot(), ...dashboard.view() });
  }
  function report(message) {
    notice = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = ''; render(); }, 4000);
    noticeTimer.unref();
    render();
    return false;
  }

  async function changeSession({ type, id: key, title }) {
    const id = sessionId(key);
    const row = dashboard.rows().find(row => row.id === id);
    if (!row || row.status === 'unknown' || pending.has(id)) return report(`${type}: session unavailable or busy`);
    const source = ownerOf(id, true);
    if (!source) return report(`${type}: no unambiguous live source`);
    pending.add(id);
    notice = '';
    try {
      const forkId = await mutateSession(source.server, { type, id, title: title && clean(title).trim() }, source.controller.signal);
      if (type !== 'compact') {
        if (type === 'fork') dashboard.action({ type: 'forked', id: key, forkId });
        else dashboard.action({ type: type === 'delete' ? 'deleted' : 'renamed', id });
        persist();
        for (const other of sources.values()) {
          if (other.view?.sessions.has(id)) other.view.refreshSessions();
        }
      }
      render();
      return true;
    } catch (error) {
      return report(`${type} failed: ${clean(error.message)}`);
    } finally {
      pending.delete(id);
    }
  }

  // Resolve only visible root sessions, never their children's usage. Prefer
  // the running runtime over a saved copy of the same session elsewhere.
  function ownerOf(id, writing = false) {
    let owner;
    for (const source of sources.values()) {
      const { view, stale } = source;
      if (!view?.sessions.has(id)) continue;
      if (stale) {
        if (writing) return;
        continue;
      }
      const row = view.sessions.get(id);
      if (row.parentID) return;
      if (owner) {
        const previous = owner.view.sessions.get(id);
        if (previous.projectID !== row.projectID || previous.directory !== row.directory) return;
        if (writing && previous.created !== row.created) return;
        const alreadyRunning = owner.view.running.has(id);
        if (writing && alreadyRunning && view.running.has(id)) return;
        if (alreadyRunning !== view.running.has(id)) {
          if (alreadyRunning) continue;
        } else if (previous.updated >= row.updated) continue;
      }
      owner = source;
    }
    return owner;
  }

  function render() {
    const rows = hasView ? dashboard.rows() : [];
    // Interactive draws seed only the viewport. Pipes have no viewport, so
    // bound their initial message reads independently of history length.
    for (const [index, row] of rows.entries()) {
      row.contextTokens = ownerOf(row.id)?.view.contextTokens(row.id, !terminal.interactive && index < 50);
    }
    const { lines, headerCount, items } = dashboardFrame(rows, {
      stale, all, color, order, groups: dashboard.groups(rows), interactive: terminal.interactive,
    });
    if (unsaved) lines[0] += ' — view not saved';
    if (notice) lines[0] = `${notice} — ${lines[0]}`;
    terminal.render(lines, { headerCount, items });
  }

  function sync(completed) {
    const now = Date.now();
    const midnight = localMidnight(now);
    if (baseline !== midnight) {
      departed.clear();
      baseline = midnight;
    }
    const sessions = new Map(), running = new Set(), unknown = new Set(), staleSessions = new Set();
    const work = readWork(now);
    const merge = rows => {
      for (const [id, row] of rows) {
        const previous = sessions.get(id);
        if (!previous) {
          sessions.set(id, row);
          continue;
        }
        // The same saved session can appear in both runtimes. Prefer fresher
        // titles without losing activity timestamps reported by the other one.
        const [newer, older] = row.updated > previous.updated ? [row, previous] : [previous, row];
        sessions.set(id, {
          ...newer,
          ambiguous: previous.ambiguous || row.ambiguous || previous.projectID !== row.projectID
            || previous.directory !== row.directory,
          parentID: newer.parentID ?? older.parentID,
          busy: Math.max(previous.busy ?? -Infinity, row.busy ?? -Infinity),
          idle: Math.max(previous.idle ?? -Infinity, row.idle ?? -Infinity),
        });
      }
    };
    let unavailable = 0;
    for (const source of sources.values()) {
      if (source.stale) unavailable++;
      if (!source.view) continue;
      merge(source.view.sessions);
      if (source.stale) for (const id of source.view.sessions.keys()) staleSessions.add(id);
      const target = source.stale ? unknown : running;
      for (const id of source.view.running) target.add(id);
    }
    for (const [id, rows] of departed) {
      // Positive evidence from a healthy runtime establishes a new baseline.
      if (running.has(id)) departed.delete(id);
      else {
        unknown.add(id);
        merge(rows);
      }
    }
    // Keep only previously observed ancestry for registered origins. A record
    // alone does not establish that its ID belongs to an OpenCode session.
    const nextHistory = new Map();
    for (const { origin } of work) {
      if (nextHistory.has(origin)) continue;
      const rows = new Map(), previous = workHistory.get(origin);
      let id = origin;
      while (id && !rows.has(id)) {
        const live = sessions.get(id);
        const row = live ?? previous?.get(id);
        if (!row) break;
        if (!live) {
          sessions.set(id, row);
          staleSessions.add(id);
        }
        rows.set(id, row);
        id = row.parentID;
      }
      if (rows.size) nextHistory.set(origin, rows);
    }
    workHistory = nextHistory;
    stale = all
      ? [warning, unavailable ? `${unavailable} source${unavailable === 1 ? '' : 's'} unavailable` : '',
        departed.size ? 'departed activity unknown' : '',
        !sources.size && !warning ? 'no local servers found' : ''].filter(Boolean).join('; ')
      : sources.values().next().value.stale;
    if (hasView) dashboard.sync({
      sessions, running, unknown, completed, work, staleSessions, freezeUntracked: !all && Boolean(stale),
    }, now);
    render();
  }

  function start(server) {
    const controller = new AbortController();
    const source = { controller, server, stale: 'connecting' };
    sources.set(server.key, source);
    return runSessionSource(server, {
      signal: controller.signal,
      metadataInterval: all ? 12_000 : 0,
      observe: id => dashboard.observe(id),
      update(reason, view) {
        if (controller.signal.aborted) return;
        const completed = [];
        if (view) {
          if (source.stale && source.view) {
            for (const id of source.view.running) if (!view.running.has(id)) completed.push(id);
          }
          hasView = true;
          source.view = view;
        }
        source.stale = reason;
        sync(completed);
      },
    });
  }

  function remove(key, source) {
    if (source.view) {
      const { sessions, running } = source.view;
      for (const id of running) {
        const rows = new Map();
        let next = id;
        while (sessions.has(next) && !rows.has(next)) {
          const row = sessions.get(next);
          rows.set(next, row);
          next = row.parentID;
        }
        departed.set(id, rows);
      }
    }
    source.controller.abort();
    sources.delete(key);
  }

  function watchMidnight() {
    const now = Date.now();
    setTimeout(() => {
      sync();
      watchMidnight();
    }, nextLocalMidnight(now) - now).unref();
  }

  render();
  watchMidnight();
  setInterval(sync, 1_000).unref();
  if (!all) return start({ key: input, origin: input, password: process.env.OPENCODE_PASSWORD });

  while (true) {
    let result;
    try {
      result = await discover();
      if (!Array.isArray(result?.servers)) throw new Error('Invalid discovery result');
      warning = result.warning ? 'server discovery warning' : '';
    } catch (error) {
      warning = error instanceof DiscoveryError ? error.message : 'server discovery unavailable';
    }
    if (result && Array.isArray(result.servers)) {
      const keys = new Set(result.servers.map(server => server.key));
      const origins = new Set(result.servers.map(server => server.origin));
      for (const [key, source] of sources) {
        if (!keys.has(key) && (!result.warning || origins.has(source.server.origin))) remove(key, source);
      }
      for (const server of result.servers) if (!sources.has(server.key)) void start(server);
    }
    sync();
    await delay(3_000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await runDashboard(process.argv.slice(2));
  } catch {
    console.error('Dashboard unavailable');
    process.exitCode = 1;
  }
}
