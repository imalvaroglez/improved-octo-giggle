import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { atomicJson, dueDate } from './core.mjs';

export const ATTEMPT_FILE = 'run-attempt.json';

function processInfo(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const row = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', TZ: 'UTC', LC_ALL: 'C' },
    }).trim();
    const [, state, birth] = /^(\S+)\s+(.+)$/.exec(row) ?? [];
    return state && birth ? { state, birth } : null;
  } catch {
    return null;
  }
}

export function captureActivity(attempt, inspect = processInfo) {
  if (attempt?.outcome !== 'running' || !Number.isSafeInteger(attempt.pid) || attempt.pid <= 0) return 'unknown';
  const running = inspect(attempt.pid);
  if (running) {
    if (running.state.startsWith('Z') || (attempt.birth && running.birth !== attempt.birth)) return 'exited';
    return attempt.birth ? 'running' : 'unknown';
  }
  try { process.kill(attempt.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return 'exited'; }
  return 'unknown';
}

export async function beginCaptureAttempt(home, startedAt, manual, cycleAt = startedAt) {
  const attempt = {
    startAt: startedAt.toISOString(), kind: manual ? 'manual' : 'scheduled',
    cycle: manual ? null : dueDate(cycleAt), pid: process.pid,
    birth: processInfo(process.pid)?.birth ?? null, outcome: 'running',
  };
  await atomicJson(path.join(home, ATTEMPT_FILE), attempt);
  return attempt;
}

export async function finishCaptureAttempt(home, attempt, outcome, end = new Date()) {
  await atomicJson(path.join(home, ATTEMPT_FILE), { ...attempt, outcome, endAt: end.toISOString() });
}
