import { execFile } from 'node:child_process';
import { readFile, readlink, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const passwordPrefix = Buffer.from('OPENCODE_PASSWORD=');

// Only these fixed diagnostics may be shown in the terminal. Never forward
// command output, credentials or arbitrary filesystem errors.
export class DiscoveryError extends Error {}

function loopbackOrigin(endpoint) {
  const match = /^(127\.[\d.]+|\[::1\]):([1-9]\d{0,4})$/.exec(endpoint);
  if (!match || Number(match[2]) > 65535
      || (match[1] !== '[::1]' && isIP(match[1]) !== 4)) return undefined;
  return `http://${endpoint}`;
}

async function listeners() {
  let stdout;
  try {
    ({ stdout } = await exec('ss', ['-H', '-ltnpe'], { timeout: 5000 }));
  } catch {
    throw new DiscoveryError('cannot run ss; check iproute2');
  }
  const byOrigin = new Map();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const row = /^LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+(.*))?$/.exec(line.trim());
    if (!row) throw new Error('Could not interpret local TCP listener information.');
    const origin = loopbackOrigin(row[1]);
    if (!origin) continue;
    const details = row[2] ?? '';
    const inode = /(?:^|\s)ino:([1-9]\d*)(?:\s|$)/.exec(details)?.[1];
    const owners = [...details.matchAll(/\bpid=([1-9]\d*),fd=(\d+)\)/g)];
    const found = byOrigin.get(origin);
    // Multiple rows may be different sockets sharing an address. Never choose
    // a credential for an endpoint whose listener ownership is ambiguous.
    byOrigin.set(origin, found ? {} : { inode, owners });
  }
  return byOrigin;
}

async function startTime(proc) {
  const value = await readFile(`${proc}/stat`, 'utf8');
  // comm (field 2) is parenthesized and can itself contain spaces and ')'.
  const start = value.slice(value.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
  if (!/^\d+$/.test(start ?? '')) throw new Error('Missing process start time.');
  return start;
}

async function stillOwns(proc, uid, trusted, fd, inode, start) {
  if ((await stat(proc)).uid !== uid || await startTime(proc) !== start) return false;
  const status = await readFile(`${proc}/status`, 'utf8');
  if (Number(/^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1]) !== uid) return false;
  const exe = await stat(`${proc}/exe`, { bigint: true });
  return exe.dev === trusted.dev && exe.ino === trusted.ino
    && await readlink(`${proc}/fd/${fd}`) === `socket:[${inode}]`
    && await startTime(proc) === start;
}

async function processPassword(proc) {
  const env = await readFile(`${proc}/environ`);
  try {
    // /proc exposes an entire NUL-delimited blob; decode only the requested key.
    for (let offset = 0; offset < env.length;) {
      const end = env.indexOf(0, offset);
      const field = env.subarray(offset, end === -1 ? env.length : end);
      if (field.subarray(0, passwordPrefix.length).equals(passwordPrefix)) {
        return field.subarray(passwordPrefix.length).toString('utf8');
      }
      if (end === -1) break;
      offset = end + 1;
    }
  } finally {
    env.fill(0);
  }
  return undefined;
}

async function sharedPassword(binary, origin) {
  const env = { ...process.env };
  delete env.OPENCODE_PASSWORD;
  const run = async (...args) => (await exec(binary, ['service', ...args], {
    env, timeout: 5000, maxBuffer: 64 * 1024,
  })).stdout;
  const matches = async () => (await run('status')).trim().replace(/\/$/, '') === origin;
  if (!await matches()) throw new Error('Shared service did not match.');
  const password = (await run('get', 'password')).replace(/\n$/, '');
  if (!password || !await matches()) throw new Error('Shared service did not match.');
  return password;
}

export async function discoverServers() {
  if (process.platform !== 'linux') throw new DiscoveryError('use a loopback URL outside Linux');
  const uid = process.geteuid();
  const binary = process.env.DASHBOARD_OPENCODE_BIN || join(homedir(), '.opencode', 'bin', 'opencode');
  if (!isAbsolute(binary)) throw new DiscoveryError('DASHBOARD_OPENCODE_BIN must be absolute');
  let trusted;
  try {
    trusted = await stat(binary, { bigint: true });
    if (!trusted.isFile()) throw new Error();
  } catch {
    throw new DiscoveryError('OpenCode not found; set DASHBOARD_OPENCODE_BIN');
  }
  const servers = [];
  const warnings = [];
  for (const [origin, { inode, owners }] of await listeners()) {
    if (!inode || owners?.length !== 1) continue;
    const [, pid, fd] = owners[0];
    const proc = `/proc/${pid}`;
    let trustedProcess = false;
    try {
      const exe = await stat(`${proc}/exe`, { bigint: true });
      if (exe.dev !== trusted.dev || exe.ino !== trusted.ino) continue;
      trustedProcess = true;
      const start = await startTime(proc);
      if (!await stillOwns(proc, uid, trusted, fd, inode, start)) continue;
      const argv = (await readFile(`${proc}/cmdline`, 'utf8')).split('\0');
      if (argv[1] !== 'serve') continue;
      const password = argv.slice(2).includes('--service')
        ? await sharedPassword(binary, origin)
        : await processPassword(proc);
      if (!await stillOwns(proc, uid, trusted, fd, inode, start)) continue;
      servers.push({ key: `${origin}/${pid}/${start}/${inode}`, origin, password });
    } catch (error) {
      // Exit races are expected; don't expose exec errors (which may contain
      // stdout/stderr), argv, or environment contents.
      if (trustedProcess && error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
        warnings.push(`Could not inspect or authenticate the OpenCode listener at ${origin}.`);
      }
    }
  }
  return { servers, ...(warnings.length ? { warning: warnings.join(' ') } : {}) };
}
