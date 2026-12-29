import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const directory = () => join(isAbsolute(process.env.XDG_STATE_HOME || '')
  ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state'), 'terminal-opencode-dashboard');
const valid = value => typeof value === 'string' && value.trim() !== ''
  && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

export function loadView() {
  try {
    const { order, hidden, aliases, favorites = [], sessionOrders = [] } =
      JSON.parse(readFileSync(join(directory(), 'view.json'), 'utf8'));
    if (Array.isArray(order) && order.every(valid)
        && Array.isArray(hidden) && hidden.every(valid)
        && Array.isArray(favorites) && favorites.every(valid)
        && Array.isArray(sessionOrders) && sessionOrders.every(pair =>
          Array.isArray(pair) && pair.length === 2 && valid(pair[0])
          && Array.isArray(pair[1]) && pair[1].every(valid))
        && Array.isArray(aliases) && aliases.every(pair =>
          Array.isArray(pair) && pair.length === 2 && pair.every(valid))) {
      return { order: [...new Set(order)], hidden, aliases, favorites,
        sessionOrders: sessionOrders.map(([key, ids]) => [key, [...new Set(ids)]]) };
    }
  } catch { /* Missing, unreadable or malformed: use the default view. */ }
  return {};
}

export function saveView(view) {
  return save('view', view);
}

export function loadVolume() {
  try {
    const level = JSON.parse(readFileSync(join(directory(), 'volume.json'), 'utf8'));
    if (Number.isInteger(level) && level >= 0 && level <= 100) return level;
  } catch { /* Missing, unreadable or malformed: use the player default. */ }
}

export function saveVolume(level) {
  return save('volume', level);
}

function save(name, value) {
  let tmp;
  try {
    const dir = directory();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmp = join(dir, `.${name}-${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, join(dir, `${name}.json`));
    return true;
  } catch (error) {
    if (tmp && error.code !== 'EEXIST') {
      try { unlinkSync(tmp); } catch { /* Best effort. */ }
    }
    return false;
  }
}
