import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localMidnight } from './dashboard-state.mjs';

const root = () => join(isAbsolute(process.env.XDG_STATE_HOME || '')
  ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state'), 'terminal-opencode-dashboard', 'jobs');
const json = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
};
const boot = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const proc = pid => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (!/^\d+$/.test(fields[19] ?? '')) throw new Error('Invalid process identity');
  return { ticks: fields[19], state: fields[0] };
};
function publish(dir, name, data) {
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, join(dir, name));
}

export async function track([origin, separator, program, ...args]) {
  if (!origin || /\s/.test(origin) || separator !== '--' || !program || program.startsWith('-')) {
    console.error('Usage: dashboard track <originating-session-id> -- <program> [args...]');
    return 2;
  }
  try {
    boot(); // Preflight Linux identity support before launching anything.
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(root(), 'job-'));
    const log = openSync(join(dir, 'output.log'), 'wx', 0o600);
    try {
      const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), dir, origin, program, ...args], {
        detached: true, stdio: ['ignore', log, log, 'ipc'],
      });
      try {
        await new Promise((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', () => reject(new Error('Supervisor exited before registration')));
          worker.once('disconnect', () => reject(new Error('Registration channel closed')));
          worker.once('message', message => message === 'registered'
            ? resolve() : reject(new Error(String(message))));
        });
      } finally {
        if (worker.connected) worker.disconnect();
        worker.unref();
      }
    } finally {
      closeSync(log);
    }
    console.log(`Tracked work registered: ${dir}`);
    return 0;
  } catch (error) {
    console.error(`Tracking registration not confirmed: ${error.message}`);
    return 1;
  }
}

function supervise([dir, origin, program, ...args]) {
  const notify = message => {
    if (process.connected) process.send(message, () => {});
  };
  const bootId = boot();
  // The shim waits for registration, then exec keeps the same PID and start ticks.
  // Its script is constant; the program and arguments are never interpolated.
  const child = spawn('/bin/sh', ['-c', 'IFS= read -r gate && [ "$gate" = go ] || exit 125\nexec "$@" </dev/null',
    'dashboard-track', program, ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
  let record;
  child.stdin.on('error', error => console.error(`Could not release launch gate: ${error.message}`));
  child.once('error', error => notify(error.message));
  child.once('exit', (code, signal) => {
    if (!record) return;
    try {
      publish(dir, 'exit.json', { ...record, endedAt: Date.now(), code, signal });
    } catch (error) {
      console.error(`Could not record exit: ${error.message}`);
    }
  });
  try {
    if (!child.pid) return;
    const { ticks } = proc(child.pid);
    const registration = { job: basename(dir), origin, pid: child.pid, ticks, bootId, startedAt: Date.now() };
    publish(dir, 'job.json', registration);
    record = registration;
    child.stdin.end('go\n');
    notify('registered');
  } catch (error) {
    child.stdin.end();
    notify(error.message);
  }
}

export function createWorkReader() {
  const previouslyRunning = new Set(), lostAt = new Map();
  return function readWork(now) {
    let entries;
    try { entries = readdirSync(root(), { withFileTypes: true }); } catch { return []; }
    let bootId;
    try { bootId = boot(); } catch { /* No live identity can be verified. */ }
    const jobs = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^job-[a-zA-Z0-9]+$/.test(entry.name)) continue;
      const dir = join(root(), entry.name);
      const job = json(join(dir, 'job.json'));
      if (!job || job.job !== entry.name || typeof job.origin !== 'string' || !job.origin
        || !Number.isSafeInteger(job.pid) || job.pid <= 0 || !/^\d+$/.test(job.ticks)
        || typeof job.bootId !== 'string' || !Number.isFinite(job.startedAt)) continue;
      const end = json(join(dir, 'exit.json'));
      const validEnd = end && ['job', 'origin', 'pid', 'ticks', 'bootId', 'startedAt'].every(key => end[key] === job[key])
        && Number.isFinite(end.endedAt) && end.endedAt >= job.startedAt
        && ((Number.isInteger(end.code) && end.code >= 0 && end.signal === null)
          || (end.code === null && /^SIG[A-Z0-9]+$/.test(end.signal)));
      let status = 'unknown', time = job.startedAt;
      if (validEnd) {
        status = end.code === 0 ? 'success' : 'failure';
        time = end.endedAt;
      } else if (bootId === job.bootId) {
        try {
          const current = proc(job.pid);
          if (current.ticks === job.ticks && !['Z', 'X', 'x'].includes(current.state)) status = 'running';
        } catch { /* Missing/unreadable is not exit evidence. */ }
      }
      if (status === 'running') previouslyRunning.add(job.job);
      else if (previouslyRunning.delete(job.job) && status === 'unknown') lostAt.set(job.job, now);
      if (status === 'unknown') time = lostAt.get(job.job) ?? time;
      else lostAt.delete(job.job);
      if (status === 'running' || (time >= localMidnight(now) && time <= now)) jobs.push({ ...job, status, time });
    }
    return jobs;
  };
}

// The internal supervisor mode requires the launcher's handshake channel.
if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) supervise(process.argv.slice(2));
