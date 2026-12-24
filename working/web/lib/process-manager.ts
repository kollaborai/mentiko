// process-manager.ts -- mentiko platform supervisor
// runs as PID 2 under tini. spawns and manages all platform processes.
// zero external dependencies. node built-ins only.

import { spawn, execFileSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import * as http from 'http';
import * as os from 'os';
import * as crypto from 'crypto';
import type {
  ProcessConfig, ProcessesFile, ReadinessConfig, IPCRequest, ProcessStatus,
} from './pm-types';
import {
  buildManagedProcessEnv,
  expandManagedProcessArgs,
  resolveManagedDevGlobalRoot,
  resolveManagedDevMcpShim,
  resolveManagedWebPort,
  shouldReplaceUnavailableDevContainerRoot,
  clearUnavailableDevContainerEnv,
} from './process-manager-env';
import { registerKollabMentikoMcpServer } from './kollabor-mcp-settings';
import {
  formatReadinessTimeout, resolveReadinessTimeout, resolveRestartDelay, reportedProcessStatus,
} from './process-manager-readiness';
import {
  pmStateDir, writePidFile, removePidFile, readPidFiles,
  pidAlive, recordedPidStillOurs, portHeldByOthers,
  pidStartTime, pidIdentityMatches, findOwnedDaemonPid,
} from './process-manager-ports';

interface ManagedProcess {
  config: ProcessConfig;
  child: ChildProcess | null;
  pid: number;
  /** pid as returned by spawn — never reset, survives daemon-fork rewrites. */
  spawnPid: number;
  /** OS start time of `pid` (process-instance identity). Null = unprovable. */
  startAt: string | null;
  /** Daemonized service proven alive by its own socket, not by a pid. Never signaled. */
  external?: boolean;
  externalMisses?: number;
  externalProbeAt?: number;
  status: string;
  restarts: number;
  startedAt: number;
  lastExit: number | null;
  lastExitCode: number | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  stoppedByUser: boolean;
}

const IPC_MAX_MSG = 512 * 1024;
const IPC_MAX_CONNS = 10;
const isDev = process.env.NODE_ENV !== 'production';
const SIGTERM_WAIT = isDev ? 1500 : 5000;
const SIGKILL_WAIT = isDev ? 500 : 2000;
const POLL_INTERVAL = 250;
const EXTERNAL_PROBE_INTERVAL = isDev ? 1000 : 5000;
const EXTERNAL_PROBE_MISSES = 3;
const CONFIG_PATHS = [
  // CLI override
  ...(process.env.PROCESS_MANAGER_CONFIG ? [process.env.PROCESS_MANAGER_CONFIG] : []),
  // dev config (only checked outside production)
  ...(isDev ? [path.join(process.cwd(), 'processes.dev.json')] : []),
  // production configs
  path.join(process.cwd(), 'lib', 'processes.json'),
  path.join(process.cwd(), 'processes.json'),
  '/opt/mentiko/processes.json',
  '/opt/mentiko/lib/processes.json',
];

const managed: Map<string, ManagedProcess> = new Map();
let startupOrder: string[] = [];
let shuttingDown = false;
let exitCode = 0;
let ipcServer: net.Server | null = null;
let ipcConns = 0;
let configPath = '';
let bootTime = Date.now();
let supervisionTimer: ReturnType<typeof setInterval> | null = null;

function log(msg: string) { process.stdout.write(`[pm] ${msg}\n`); }
function logErr(msg: string) { process.stderr.write(`[pm] ${msg}\n`); }
function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }
function expandEnv(s: string) { return s.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, n) => process.env[n] || ''); }
function slugPart(value: string): string {
  const slug = value
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return slug || 'root';
}
function derivePtyDaemonName(root: string, namespace: string, org: string): string {
  return ['mentiko', slugPart(root), slugPart(namespace || 'default'), slugPart(org || 'default')].join('-');
}
function errorMessage(err: unknown, fallback = 'internal error') {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return fallback;
}

// -- config --

function findConfig(): string {
  for (const p of CONFIG_PATHS) if (fs.existsSync(p)) return p;
  throw new Error('processes.json not found in: ' + CONFIG_PATHS.join(', '));
}

function loadConfig(fp: string): ProcessesFile {
  const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as ProcessesFile;
  if (!parsed.version || !Array.isArray(parsed.processes))
    throw new Error('invalid processes.json: missing version or processes array');
  return parsed;
}

function saveConfig(fp: string, config: ProcessesFile) {
  const tmp = fp + '.tmp.' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmp, fp);
}

// -- topological sort (kahn's) --

function topoSort(procs: ProcessConfig[]): string[] {
  const names = new Set(procs.map(p => p.name));
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const p of procs) { inDeg.set(p.name, 0); adj.set(p.name, []); }

  for (const p of procs) {
    for (const dep of p.dependsOn || []) {
      if (!names.has(dep)) throw new Error(`"${p.name}" depends on unknown "${dep}"`);
      adj.get(dep)!.push(p.name);
      inDeg.set(p.name, (inDeg.get(p.name) || 0) + 1);
    }
  }

  const byOrder = (a: string, b: string) =>
    (procs.find(p => p.name === a)!.order ?? 999) - (procs.find(p => p.name === b)!.order ?? 999);
  const queue: string[] = procs.filter(p => inDeg.get(p.name) === 0).map(p => p.name).sort(byOrder);
  const result: string[] = [];

  while (queue.length) {
    const name = queue.shift()!;
    result.push(name);
    for (const next of adj.get(name) || []) {
      const d = inDeg.get(next)! - 1;
      inDeg.set(next, d);
      if (d === 0) { queue.push(next); queue.sort(byOrder); }
    }
  }
  if (result.length !== procs.length) throw new Error('circular dependency in processes.json');
  return result;
}

// -- readiness probes --

function checkSocket(sockPath: string): Promise<boolean> {
  const p = expandEnv(sockPath);
  return new Promise(resolve => {
    fs.access(p, fs.constants.F_OK, err => {
      if (err) return resolve(false);
      const c = net.createConnection(p);
      c.on('connect', () => { c.destroy(); resolve(true); });
      c.on('error', () => { c.destroy(); resolve(false); });
      c.setTimeout(1000, () => { c.destroy(); resolve(false); });
    });
  });
}

function checkPort(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const c = net.createConnection({ host: '127.0.0.1', port });
    c.on('connect', () => { c.destroy(); resolve(true); });
    c.on('error', () => { c.destroy(); resolve(false); });
    c.setTimeout(1000, () => { c.destroy(); resolve(false); });
  });
}

function checkHttp(url: string): Promise<boolean> {
  return new Promise(resolve => {
    const r = http.get(url, res => {
      res.resume();
      resolve(!!res.statusCode && res.statusCode >= 200 && res.statusCode < 300);
    });
    r.on('error', () => resolve(false));
    r.setTimeout(2000, () => { r.destroy(); resolve(false); });
  });
}

async function waitReady(_name: string, r: ReadinessConfig | undefined): Promise<boolean> {
  if (!r || r.type === 'none') return true;
  const timeoutMs = resolveReadinessTimeout(r);
  if (r.type === 'timer') { await sleep(timeoutMs); return true; }
  const deadline = Date.now() + timeoutMs;
  const interval = r.interval || POLL_INTERVAL;
  while (Date.now() < deadline) {
    if (shuttingDown) return false;
    let ok = false;
    if (r.type === 'socket' && r.path) ok = await checkSocket(r.path);
    else if (r.type === 'port' && r.port) ok = await checkPort(r.port);
    else if (r.type === 'http' && r.url) ok = await checkHttp(r.url);
    if (ok) return true;
    await sleep(interval);
  }
  return false;
}

// -- process lifecycle --

function spawnChild(config: ProcessConfig): ManagedProcess {
  const env = buildManagedProcessEnv(config);
  // Keep a daemonized service's own fork in this spawned process group so
  // ownership remains provable after its launcher exits.
  if (config.daemonize) env.MENTIKO_PM_KEEP_DAEMON_GROUP = '1';
  // Hand the path to the child: when both sides worked it out themselves they
  // disagreed, and a healthy worker was restarted at every timeout.
  if (config.heartbeatTimeoutMs) {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    env.MENTIKO_HEARTBEAT_FILE = heartbeatPath(config.name);
  }
  const child: ChildProcess = spawn(config.cmd, expandManagedProcessArgs(config.args || [], process.env), {
    env: env as unknown as NodeJS.ProcessEnv,
    cwd: config.cwd || process.cwd(),
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });
  const m: ManagedProcess = {
    config, child, pid: child.pid || 0, spawnPid: child.pid || 0,
    startAt: child.pid ? pidStartTime(child.pid) : null,
    status: 'starting',
    restarts: 0, startedAt: Date.now(),
    lastExit: null, lastExitCode: null,
    restartTimer: null, stoppedByUser: false,
  };
  child.on('exit', (code: number | null, signal: string | null) => handleExit(m, code, signal));
  child.on('error', (err: Error) => {
    logErr(`${config.name} spawn error: ${err.message}`);
    const readinessPending = m.status === 'starting';
    m.status = 'crashed';
    if (readinessPending && config.critical && config.restart?.retryOnStartup) return;
    scheduleRestart(m);
  });
  // record the spawned pid + its OS start time (process-instance identity) so
  // a later cleanup can tell our orphans from anyone else's process (issue
  // #105). daemon-fork rewrites this on discovery. A pid alone is not ownership.
  writePidFile(stateDir(), {
    name: config.name, pid: m.pid, cmd: config.cmd,
    ...(m.startAt ? { start: m.startAt } : {}),
  });
  return m;
}

function handleExit(m: ManagedProcess, code: number | null, signal: string | null) {
  const name = m.config.name;
  const readinessPending = m.status === 'starting';
  m.lastExit = Date.now();
  m.lastExitCode = code;
  m.child = null;
  if (shuttingDown) { m.status = 'stopped'; return; }
  m.pid = 0;
  if (m.stoppedByUser) { m.status = 'stopped'; log(`${name} stopped`); return; }

  const uptime = m.lastExit - m.startedAt;
  const desc = signal ? `signal ${signal}` : `code ${code}`;

  // daemon fork pattern: parent exits 0 after readiness probe passed.
  // the real daemon (forked child) is still running. don't restart.
  // find the forked daemon's PID so we can kill it on shutdown.
  // gated on config.daemonize so we don't mistake a normal foreground
  // process's exit for a fork pattern (which would leave us tracking
  // some other random matching pid and spawn a duplicate on the next
  // restart tick — see EADDRINUSE :3000 incident on v0.3.21/22).
  if (m.config.daemonize && code === 0 && m.status === 'ready') {
    if (!adoptDaemonPid(m, 'parent exited')) {
      m.status = 'crashed';
      scheduleRestart(m);
    }
    return;
  }

  // same fork pattern but parent exits before readiness probe completes.
  if (m.config.daemonize && code === 0 && m.status === 'starting') {
    log(`${name} parent exited (${desc}), waiting for daemon readiness...`);
    return;
  }

  m.status = 'crashed';
  if (uptime >= (m.config.restart?.resetAfter ?? 60000)) m.restarts = 0;
  if (code === 0 && !(m.config.restart?.enabled ?? true)) {
    m.status = 'stopped'; log(`${name} exited cleanly (${desc})`); return;
  }
  if (readinessPending && m.config.critical && m.config.restart?.retryOnStartup) {
    log(`${name} exited before readiness; startup retry will follow its readiness window`);
    return;
  }
  log(`${name} crashed (${desc}), uptime ${Math.round(uptime / 1000)}s`);
  scheduleRestart(m);
}

function scheduleRestart(m: ManagedProcess) {
  if (shuttingDown) return;
  const restart = m.config.restart;
  if (restart && !restart.enabled) { m.status = 'stopped'; return; }
  // one restart timer per managed object: a crash while an earlier timer is
  // still pending must replace it, never stack a second one (codex rev2 P1).
  if (m.restartTimer) { clearTimeout(m.restartTimer); m.restartTimer = null; }
  const nextRestart = resolveRestartDelay(restart, m.restarts);
  if (!nextRestart) { m.status = 'stopped'; return; }
  const max = nextRestart.maxRestarts;
  if (nextRestart.exhausted && (m.config.critical || m.config.daemonize)) {
    // Critical services still give up (a stack/container restart is their
    // recovery path). Daemonized services use their configured restart budget
    // before the same critical-service takedown policy applies.
    m.status = 'failed';
    logErr(`${m.config.name} exceeded max restarts (${max}/${max}), giving up`);
    if (m.config.critical) { logErr(`critical process ${m.config.name} failed, shutting down`); exitCode = 1; shutdown(); }
    return;
  }
  const delay = nextRestart.delayMs;
  m.restarts++;
  log(nextRestart.exhausted
    ? `${m.config.name} restart budget exhausted (${max}), still retrying in ${delay}ms (capped backoff, attempt ${m.restarts})`
    : `${m.config.name} restarting in ${delay}ms (attempt ${m.restarts}/${max})`);
  m.restartTimer = setTimeout(async () => {
    m.restartTimer = null;
    if (!shuttingDown) await startOne(m.config);
  }, delay);
}

interface StartOptions {
  abortCriticalReadinessTimeout?: boolean;
}

async function startOne(config: ProcessConfig, options: StartOptions = {}): Promise<ManagedProcess> {
  const prev = managed.get(config.name);
  if (prev?.restartTimer) {
    clearTimeout(prev.restartTimer);
    prev.restartTimer = null;
  }
  // A ready service can be skipped only while its tracked process identity is
  // still live. Daemonized services are checked against their adopted PID.
  if (prev?.status === 'ready' && hasLiveProcess(prev)) {
    log(`${config.name} already ready, skipping duplicate start`);
    return prev;
  }
  // issue #105: never kill a foreign port holder. If the readiness port is
  // held by anything this manager did not record, refuse to start and say why.
  // If the port cannot even be inspected, that is also a refusal — absence of
  // tooling must not read as "port is free" (fail closed).
  // This failure is intentionally terminal (no retry): retrying cannot make a
  // foreign process go away, and critical services stop the manager so the
  // container/stack restart is the recovery path.
  const heldPort = readinessPort(config.readiness);
  if (heldPort !== null) {
    const ownPids = new Set<number>([process.pid]);
    managed.forEach(m => { if (m.pid) ownPids.add(m.pid); });
    let holders: ReturnType<typeof portHeldByOthers> = [];
    let inspectionFailed = false;
    try {
      holders = portHeldByOthers(heldPort, ownPids);
    } catch (e: unknown) {
      inspectionFailed = true;
      logErr(`cannot verify port ${heldPort} for ${config.name}: ${errorMessage(e)}; refusing to start it`);
    }
    for (const h of holders) {
      logErr(`port ${heldPort} is held by ${h.command} (pid ${h.pid}); stop it or change the port in ${configPath || 'the process config'}`);
    }
    if (inspectionFailed || holders.length) {
      const m: ManagedProcess = {
        config, child: null, pid: 0, spawnPid: 0, startAt: null, status: 'failed',
        restarts: prev?.restarts ?? 0, startedAt: Date.now(),
        lastExit: null, lastExitCode: null,
        restartTimer: null, stoppedByUser: prev?.stoppedByUser ?? false,
      };
      managed.set(config.name, m);
      // A critical process that cannot take its port goes through the same
      // critical-failure policy on restart as at initial startup: exit nonzero
      // and stop siblings, never sit failed forever (issue #105 round 2).
      if (config.critical) {
        logErr(`critical process ${config.name} cannot start (port ${heldPort} ${inspectionFailed ? 'unverifiable' : 'held by another process'}), shutting down`);
        exitCode = 1;
        await shutdown();
      }
      return m;
    }
  }
  const m = spawnChild(config);
  m.restarts = prev?.restarts ?? 0;
  m.stoppedByUser = prev?.stoppedByUser ?? false;
  managed.set(config.name, m);
  const ready = await waitReady(config.name, config.readiness);
  // codex rev2 P1: a fast-exiting process can restart (replacing this
  // ManagedProcess with a newer generation) while this readiness wait is
  // still pending. The stale wait must not touch state or schedule timers on
  // the obsolete generation — that would let two generations both spawn
  // children. Abandon it entirely.
  if (managed.get(config.name) !== m) {
    log(`${config.name} readiness wait finished on an obsolete generation, ignoring`);
    return m;
  }
  // Readiness only succeeds for daemonized services once the daemon is proven:
  // by a manager-owned pid, or by its socket after the launcher exited cleanly.
  const daemonVerified = ready && (!config.daemonize
    || adoptDaemonPid(m, 'readiness verified')
    || await acceptExternalDaemon(m));
  if (managed.get(config.name) !== m || shuttingDown) return m;
  if (ready && daemonVerified && (config.daemonize || m.child || m.pid)) {
    m.status = 'ready';
    const r = config.readiness;
    const detail = !r ? '' : r.type === 'socket' && r.path ? ` (socket at ${expandEnv(r.path)})`
      : r.type === 'port' && r.port ? ` (port ${r.port})`
      : r.type === 'http' && r.url ? ` (${r.url})` : '';
    log(`${config.name} ready${detail}`);
  } else if (!shuttingDown) {
    if (ready) {
      // issue #136: the child died while the readiness probe was running.
      // handleExit already ran (it scheduled a restart); never report ready
      // for a dead process and do not schedule a second restart timer.
      logErr(`${config.name} was not ready with a live verified process`);
      if (config.daemonize && m.child) await killProc(m);
      m.status = 'crashed';
      if (!m.restartTimer) scheduleRestart(m);
    } else {
      const timeoutMs = resolveReadinessTimeout(config.readiness);
      logErr(formatReadinessTimeout(config.name, config.readiness, timeoutMs, expandEnv));
      await killProc(m);
      m.status = 'crashed';
      if (options.abortCriticalReadinessTimeout && config.critical) {
        const retry = config.restart?.retryOnStartup
          ? resolveRestartDelay(config.restart, m.restarts)
          : null;
        if (retry && !retry.exhausted) {
          m.restarts++;
          log(`${config.name} retrying startup in ${retry.delayMs}ms after readiness timeout (attempt ${m.restarts}/${retry.maxRestarts})`);
          await sleep(retry.delayMs);
          if (shuttingDown) return m;
          return startOne(config, options);
        }
        m.status = 'failed';
        logErr(`${config.name} failed readiness during startup after ${m.restarts} retries (max ${config.restart?.maxRestarts ?? 0})`);
        exitCode = 1;
        await shutdown();
      } else {
        scheduleRestart(m);
      }
    }
  }
  return m;
}

// -- process control --

// Find the daemon forked by a daemonizing config. The candidate must descend
// from our spawned parent or share its process group; a bare pgrep match is
// someone else's daemon and is never adopted (issue #105).
function findDaemonPid(config: ProcessConfig, parentPid: number): number | null {
  const pattern = `${config.cmd}.*${(config.args || [])[0] || ''}`;
  const tracked = new Set<number>([process.pid]);
  managed.forEach(m => { if (m.pid) tracked.add(m.pid); });
  return findOwnedDaemonPid(pattern, parentPid, tracked);
}

// Adopt a discovered daemon pid only when its process-instance identity (OS
// start time) can be read; an unprovable pid is never recorded, because every
// later signal re-checks that identity and would have to refuse anyway.
function adoptDaemonPid(m: ManagedProcess, why: string): boolean {
  const daemonPid = findDaemonPid(m.config, m.spawnPid);
  if (!daemonPid) {
    log(`${m.config.name} ${why}, daemon pid unknown (no candidate descends from pid ${m.spawnPid} or shares its process group) -- not tracked, will not be signaled`);
    return false;
  }
  const start = pidStartTime(daemonPid);
  if (!start) {
    log(`${m.config.name} ${why}, daemon pid ${daemonPid} identity unreadable -- not tracked, will not be signaled`);
    return false;
  }
  m.pid = daemonPid;
  m.startAt = start;
  writePidFile(stateDir(), { name: m.config.name, pid: daemonPid, cmd: m.config.cmd, start });
  log(`${m.config.name} ${why}, daemon pid ${daemonPid}`);
  return true;
}

// The released pty-mgr always detaches its daemon, and an already running
// daemon makes the launcher exit 0 without forking, so neither leaves a pid we
// can prove. The service's own socket is the proof then: accept it only after
// the launcher exited cleanly. A launcher that holds the socket itself is not a
// daemon and still fails. With no pid recorded, nothing here can signal it.
async function acceptExternalDaemon(m: ManagedProcess): Promise<boolean> {
  const r = m.config.readiness;
  if (r?.type !== 'socket' || !r.path) return false;
  if (!await waitExit(m, resolveReadinessTimeout(r)) || m.lastExitCode !== 0) return false;
  if (!await checkSocket(r.path)) return false;
  m.external = true;
  log(`${m.config.name} daemon answers on its socket; supervising it by socket`);
  return true;
}

function externalRefusal(name: string): string {
  return `${name} daemon is not owned by this manager, so it was left running; stop it with its own command`;
}

async function superviseExternalDaemon(m: ManagedProcess) {
  const r = m.config.readiness;
  if (r?.type !== 'socket' || !r.path) return;
  const now = Date.now();
  if (now < (m.externalProbeAt ?? 0)) return;
  // set before the await: the supervision timer does not wait for this probe
  m.externalProbeAt = now + EXTERNAL_PROBE_INTERVAL;
  const alive = await checkSocket(r.path);
  if (shuttingDown || managed.get(m.config.name) !== m || m.status !== 'ready') return;
  m.externalMisses = alive ? 0 : (m.externalMisses ?? 0) + 1;
  if (m.externalMisses < EXTERNAL_PROBE_MISSES) return;
  logErr(`${m.config.name} daemon stopped answering on its socket; scheduling restart`);
  if (Date.now() - m.startedAt >= (m.config.restart?.resetAfter ?? 60000)) m.restarts = 0;
  m.external = false;
  m.status = 'crashed';
  scheduleRestart(m);
}

async function superviseProcesses() {
  if (shuttingDown) return;
  for (const m of managed.values()) {
    if (m.status !== 'ready') continue;
    if (m.external) { void superviseExternalDaemon(m); continue; }
    if (m.config.daemonize && !hasLiveProcess(m)) {
      logErr(`${m.config.name} daemon pid ${m.pid} is no longer the verified process; scheduling restart`);
      m.pid = 0;
      m.startAt = null;
      m.status = 'crashed';
      removePidFile(stateDir(), m.config.name);
      scheduleRestart(m);
      continue;
    }
    if (!m.config.heartbeatTimeoutMs || !m.child) continue;
    let heartbeatAt = m.startedAt;
    // The file can be left over from an earlier start, so it never counts
    // against this one.
    try { heartbeatAt = Math.max(heartbeatAt, fs.statSync(heartbeatPath(m.config.name)).mtimeMs); } catch {}
    const elapsed = Date.now() - heartbeatAt;
    if (elapsed <= m.config.heartbeatTimeoutMs) continue;
    logErr(`${m.config.name} heartbeat stale for ${elapsed}ms (limit ${m.config.heartbeatTimeoutMs}ms); terminating for supervised restart`);
    m.status = 'stopping';
    await killProc(m);
  }
}

function killTree(pid: number, signal: NodeJS.Signals) {
  // kill the entire process group (detached children are group leaders)
  try { process.kill(-pid, signal); } catch {}
  // also kill the process directly in case it's not a group leader
  try { process.kill(pid, signal); } catch {}
}

function readinessPort(readiness: ReadinessConfig | undefined): number | null {
  if (!readiness) return null;
  if (readiness.type === 'port' && readiness.port) return readiness.port;
  if (readiness.type === 'http' && readiness.url) {
    try {
      const url = new URL(readiness.url);
      return Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    } catch {}
  }
  return null;
}

// Signal a recorded pid only if its process-instance identity still matches.
// Before EVERY signal, including the SIGKILL escalation: a recycled pid has a
// different OS start time and must never be signaled (issue #105). Fail
// closed: unreadable identity = not ours.
function signalIfOurs(m: ManagedProcess, signal: NodeJS.Signals, what: string): boolean {
  if (!pidIdentityMatches(m.pid, m.startAt)) {
    logErr(`${m.config.name}: refusing ${what} to pid ${m.pid} — identity cannot be verified (recorded start: ${m.startAt ?? 'none'}), pid may have been recycled; removing pid file`);
    return false;
  }
  killTree(m.pid, signal);
  return true;
}

async function killProc(m: ManagedProcess) {
  if (m.restartTimer) { clearTimeout(m.restartTimer); m.restartTimer = null; }
  if (!m.pid) return;
  m.status = 'stopping';
  if (!signalIfOurs(m, 'SIGTERM', 'SIGTERM')) { removePidFile(stateDir(), m.config.name); return; }
  if (m.child) {
    if (!await waitExit(m, SIGTERM_WAIT) && m.child) {
      signalIfOurs(m, 'SIGKILL', 'SIGKILL escalation');
      await waitExit(m, SIGKILL_WAIT);
    }
  } else {
    // daemon fork: no child handle, just wait for pid to die
    await sleep(SIGTERM_WAIT);
    try {
      process.kill(m.pid, 0);
      if (!signalIfOurs(m, 'SIGKILL', 'SIGKILL escalation')) { removePidFile(stateDir(), m.config.name); return; }
      await sleep(SIGKILL_WAIT);
    } catch {}
  }
  // issue #105: only pids this manager recorded are ever signaled. The stale
  // own-process case (a previous crashed PM leaving orphans) is handled from
  // our own pid files at housekeeping time, never by port scanning here.
  removePidFile(stateDir(), m.config.name);
}

function stateDir(): string {
  return pmStateDir(os.homedir());
}

function heartbeatPath(name: string): string {
  return path.join(stateDir(), `${name}.heartbeat`);
}

// codex rev2 P2: liveness for status/list must be verified, not inferred from
// references. A daemonized child handle is null by design; a discovered daemon
// pid can die with no exit event ever reaching us. Only a live pid (or a live
// child handle, which carries its own exit event) counts.
function hasLiveProcess(m: ManagedProcess): boolean {
  if (m.external) return true; // cleared by superviseExternalDaemon when the socket dies
  if (m.config.daemonize) return m.pid > 0 && pidIdentityMatches(m.pid, m.startAt);
  if (m.child) return true;
  return m.pid > 0 && pidIdentityMatches(m.pid, m.startAt);
}

function waitExit(m: ManagedProcess, timeout: number): Promise<boolean> {
  return new Promise(resolve => {
    if (!m.child) return resolve(true);
    const t = setTimeout(() => resolve(false), timeout);
    m.child.once('exit', () => { clearTimeout(t); resolve(true); });
  });
}

// -- graceful shutdown --

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (supervisionTimer) { clearInterval(supervisionTimer); supervisionTimer = null; }
  // ignore further signals so we can finish cleanup
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('SIGINT');
  process.on('SIGTERM', () => {});
  process.on('SIGINT', () => { log('shutdown in progress, please wait...'); });

  // hard timeout: if cleanup takes too long, force exit
  const hardTimeout = setTimeout(() => {
    logErr('shutdown timed out, force exiting');
    managed.forEach(m => { if (m.pid) signalIfOurs(m, 'SIGKILL', 'shutdown timeout kill'); });
    process.exit(1);
  }, isDev ? 10000 : 15000);

  log('shutting down...');
  managed.forEach(m => { if (m.restartTimer) { clearTimeout(m.restartTimer); m.restartTimer = null; } });
  if (ipcServer) { ipcServer.close(); ipcServer = null; }
  // kill all processes in parallel for faster shutdown
  const killPromises = [...managed.entries()]
    .filter(([, m]) => m.child || m.pid)
    .map(async ([name, m]) => {
      log(`stopping ${name} (pid ${m.pid})...`);
      await killProc(m);
      m.status = 'stopped';
      log(`${name} stopped`);
    });
  await Promise.all(killPromises);
  clearTimeout(hardTimeout);
  log('all processes stopped, exiting');
  process.exit(exitCode);
}

// -- IPC server --

// path is duplicated in startIpc + shutdownPriorPm by design — both functions
// need to know the same socket location without ordering dependencies.
function pmSocketPath(): string {
  return path.join(os.homedir(), '.mentiko-pm', 'pm.sock');
}

// Asks the engine's python (same `python` processes.dev.json runs) where it
// would put its config dir with KOLLAB_CONFIG_DIR=dir. Any failure = no.
function kollabEngineHonorsConfigDir(dir: string): boolean {
  try {
    const out = execFileSync(
      'python',
      ['-c', 'from kollabor_config.config_utils import get_config_directory as g; print(g())'],
      { encoding: 'utf-8', env: { ...process.env, KOLLAB_CONFIG_DIR: dir }, timeout: 10000 },
    ).trim();
    return path.resolve(out) === path.resolve(dir);
  } catch {
    return false;
  }
}

// If a previous process-manager is still running, send it a shutdown over IPC
// and wait for it to release the socket. Without this, two PMs coexist and
// both keep their kollabor-engine/worker/etc subprocesses alive — leading to
// EADDRINUSE crash loops on ports 7443, 3099, etc.
async function shutdownPriorPm(): Promise<void> {
  const sockPath = pmSocketPath();
  if (!fs.existsSync(sockPath)) return;

  // try connecting. If the socket is stale (no listener), unlink and continue.
  const connectable = await new Promise<boolean>((resolve) => {
    const client = net.createConnection(sockPath);
    const done = (ok: boolean) => { try { client.destroy(); } catch {} resolve(ok); };
    client.once('connect', () => done(true));
    client.once('error', () => done(false));
    setTimeout(() => done(false), 500);
  });

  if (!connectable) {
    try { fs.unlinkSync(sockPath); } catch {}
    return;
  }

  // someone's listening. send a shutdown request.
  await new Promise<void>((resolve) => {
    const client = net.createConnection(sockPath);
    let acked = false;
    client.once('connect', () => {
      const req = { id: crypto.randomBytes(4).toString('hex'), cmd: 'shutdown' };
      client.write(JSON.stringify(req) + '\n');
    });
    client.on('data', () => { acked = true; client.destroy(); });
    client.once('close', () => resolve());
    client.once('error', () => resolve());
    setTimeout(() => { if (!acked) { try { client.destroy(); } catch {} resolve(); } }, 1000);
  });
  log('prior process-manager acked shutdown, waiting for it to exit...');

  // wait for the prior PM to actually exit (socket disappears or becomes stale).
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(200);
    if (!fs.existsSync(sockPath)) return;
    // socket file may persist even after server closes; probe it.
    const stillListening = await new Promise<boolean>((resolve) => {
      const probe = net.createConnection(sockPath);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => resolve(false));
      setTimeout(() => { try { probe.destroy(); } catch {} resolve(false); }, 250);
    });
    if (!stillListening) {
      try { fs.unlinkSync(sockPath); } catch {}
      return;
    }
  }
  // prior PM ignored shutdown — log and continue; port-killer will handle the rest.
  logErr('prior process-manager did not exit within 8s, continuing anyway');
  try { fs.unlinkSync(sockPath); } catch {}
}

function startIpc() {
  const sockPath = pmSocketPath();
  const sockDir = path.dirname(sockPath);
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

  ipcServer = net.createServer(conn => {
    if (ipcConns >= IPC_MAX_CONNS) {
      conn.write(JSON.stringify({ id: '', ok: false, error: 'max connections' }) + '\n');
      conn.destroy(); return;
    }
    ipcConns++;
    let buf = '';
    conn.on('data', (data: Buffer) => {
      buf += data.toString();
      if (buf.length > IPC_MAX_MSG) {
        conn.write(JSON.stringify({ id: '', ok: false, error: 'message too large' }) + '\n');
        conn.destroy(); return;
      }
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        handleIpc(line, conn);
      }
    });
    conn.on('close', () => ipcConns--);
    conn.on('error', () => ipcConns--);
  });

  ipcServer.listen(sockPath, () => { fs.chmodSync(sockPath, 0o600); log(`IPC listening at ${sockPath}`); });
}

async function handleIpc(raw: string, conn: net.Socket) {
  let req: IPCRequest;
  try { req = JSON.parse(raw); } catch {
    conn.write(JSON.stringify({ id: '', ok: false, error: 'invalid json' }) + '\n'); return;
  }
  const ok = (data: unknown) => conn.write(JSON.stringify({ id: req.id, ok: true, data }) + '\n');
  const fail = (error: string) => conn.write(JSON.stringify({ id: req.id, ok: false, error }) + '\n');

  try {
    switch (req.cmd) {
      case 'status': {
        const procs = Array.from(managed.values()).map(m => {
          // issue #136: never report "ready" for a non-daemonized service with
          // no live process. Daemonized services report exactly what main
          // reports (their liveness supervision is a follow-up).
          const status = m.config.daemonize
            ? (m.status as ProcessStatus)
            : reportedProcessStatus(m.status as ProcessStatus, hasLiveProcess(m));
          return {
            name: m.config.name, pid: m.pid, status, restarts: m.restarts,
            uptime: status === 'ready' ? Date.now() - m.startedAt : 0,
            lastExit: m.lastExit, lastExitCode: m.lastExitCode,
          };
        });
        ok({ processes: procs, uptime: Date.now() - bootTime, version: 1 });
        break;
      }
      case 'list': {
        ok({ processes: Array.from(managed.values()).map(m => {
          const status = m.config.daemonize
            ? (m.status as ProcessStatus)
            : reportedProcessStatus(m.status as ProcessStatus, hasLiveProcess(m));
          return {
            name: m.config.name, status, pid: m.pid,
            uptime: status === 'ready' ? Date.now() - m.startedAt : 0, restarts: m.restarts,
          };
        })});
        break;
      }
      case 'stop': {
        const { name } = req.data || {};
        if (!name) return fail('missing name');
        const m = managed.get(name);
        if (!m) return fail('process not found');
        if (m.external) return fail(externalRefusal(name));
        m.stoppedByUser = true;
        await killProc(m);
        m.status = 'stopped';
        ok({ name, status: 'stopped' });
        break;
      }
      case 'start': {
        const d = req.data;
        if (!d?.name || !d?.cmd) return fail('missing name or cmd');
        const ex = managed.get(d.name);
        if (ex?.child) return fail('process already running');
        const cfg: ProcessConfig = {
          name: d.name, cmd: d.cmd, args: d.args || [], env: d.env || {},
          cwd: d.cwd || process.cwd(),
          readiness: d.readiness || { type: 'none' as const },
          restart: {
            enabled: true, maxRestarts: 5, baseDelay: 1000,
            maxDelay: 30000, resetAfter: 60000, ...d.restart,
          },
          critical: d.critical ?? false, order: 999,
        };
        const file = loadConfig(configPath);
        const idx = file.processes.findIndex((p: ProcessConfig) => p.name === cfg.name);
        if (idx >= 0) file.processes[idx] = cfg; else file.processes.push(cfg);
        saveConfig(configPath, file);
        const m = await startOne(cfg);
        if (!startupOrder.includes(cfg.name)) startupOrder.push(cfg.name);
        ok({ name: cfg.name, pid: m.pid, status: m.status });
        break;
      }
      case 'remove': {
        const { name } = req.data || {};
        if (!name) return fail('missing name');
        const m = managed.get(name);
        if (!m) return fail('process not found');
        if (m.config.critical) return fail('cannot remove critical process');
        if (m.child) { m.stoppedByUser = true; await killProc(m); }
        managed.delete(name);
        startupOrder = startupOrder.filter(n => n !== name);
        const file = loadConfig(configPath);
        file.processes = file.processes.filter((p: ProcessConfig) => p.name !== name);
        saveConfig(configPath, file);
        ok({ name, removed: true });
        break;
      }
      case 'restart': {
        const { name } = req.data || {};
        if (!name) return fail('missing name');
        const m = managed.get(name);
        if (!m) return fail('process not found');
        if (m.external) return fail(externalRefusal(name));
        if (m.child) { m.stoppedByUser = true; await killProc(m); }
        m.stoppedByUser = false;
        m.restarts = 0;
        const restarted = await startOne(m.config);
        ok({ name, pid: restarted.pid, status: restarted.status });
        break;
      }
      case 'shutdown': {
        ok({ shutting_down: true });
        setTimeout(() => shutdown(), 100);
        break;
      }
      default: fail('unknown command');
    }
  } catch (err: unknown) { fail(errorMessage(err)); }
}

// -- housekeeping --

async function housekeep(config: ProcessesFile) {
  if (!process.env.PATH?.includes('/opt/mentiko/bin'))
    process.env.PATH = `/opt/mentiko/bin:${process.env.PATH || ''}`;

  // Dev: load web/.env.local into process.env BEFORE any env-sensitive code
  // runs. next.js auto-loads it for its own process, but process-manager runs
  // first and its env (whitelisted) is what children inherit. Without this,
  // values set in .env.local lose to any defaults we generate below.
  if (isDev) {
    const envFile = [
      path.join(process.cwd(), '.env.local'),
      path.join(process.cwd(), 'web', '.env.local'),
    ].find(candidate => fs.existsSync(candidate));
    if (envFile) {
      try {
        const content = fs.readFileSync(envFile, 'utf-8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq < 1) continue;
          const key = trimmed.slice(0, eq).trim();
          let value = trimmed.slice(eq + 1).trim();
          if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
          ) {
            value = value.slice(1, -1);
          }
          if (!process.env[key]) process.env[key] = value;
        }
      } catch {} // non-fatal
    }
  }

  const home = os.homedir();
  const appRootExists = fs.existsSync('/app');
  const inheritedUnavailableContainerRoot = shouldReplaceUnavailableDevContainerRoot(
    process.env,
    appRootExists,
  );
  if (isDev && inheritedUnavailableContainerRoot) {
    const dropped = clearUnavailableDevContainerEnv(process.env, appRootExists);
    if (dropped.length > 0) log(`dropped unavailable container environment: ${dropped.join(', ')}`);
  }
  if (isDev && ((!process.env.MENTIKO_GLOBAL_ROOT && !process.env.MENTIKO_ROOT) || inheritedUnavailableContainerRoot)) {
    const rootEnvironment = inheritedUnavailableContainerRoot
      ? { ...process.env, MENTIKO_GLOBAL_ROOT: undefined, MENTIKO_ROOT: undefined }
      : process.env;
    process.env.MENTIKO_GLOBAL_ROOT = resolveManagedDevGlobalRoot(rootEnvironment, home);
  }
  const skelDir = '/opt/mentiko/skel';
  if (fs.existsSync(skelDir)) {
    for (const rc of ['.bashrc', '.zshrc']) {
      const target = path.join(home, rc);
      const source = path.join(skelDir, rc);
      if (!fs.existsSync(source)) continue;
      try {
        const content = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';
        if (!content.includes('/opt/mentiko/bin')) { fs.copyFileSync(source, target); log(`seeded ${rc} from skel/`); }
      } catch {} // non-fatal
    }
  }

  fs.mkdirSync(path.join(home, '.pty-manager'), { recursive: true });

  // namespace dirs: only in container (/app exists) or if MENTIKO_GLOBAL_ROOT/MENTIKO_ROOT is set
  const nsRoot = process.env.MENTIKO_GLOBAL_ROOT || process.env.MENTIKO_ROOT || (fs.existsSync('/app') ? '/app' : null);
  if (nsRoot) {
    const nsId = process.env.NAMESPACE_ID || 'default';
    for (const d of [
      'chains', 'state', 'events', 'workspace', 'workspaces', 'runs',
      'reports', 'agent-profiles', 'jobs', 'schedules', 'decisions',
      'metrics', 'debug', 'runspace', 'watchdog-hooks',
    ]) fs.mkdirSync(path.join(nsRoot, 'namespaces', nsId, d), { recursive: true });
  }

  // startup diagnostic: log resolved namespace identity, warn if "default" in production
  const nsId = process.env.NAMESPACE_ID || 'default';
  const oId = process.env.ORG_ID || 'default';
  const tier = process.env.MENTIKO_TIER;
  if (!process.env.PTY_DAEMON) {
    process.env.PTY_DAEMON = derivePtyDaemonName(nsRoot || path.join(home, '.mentiko'), nsId, oId);
  }
  log(`namespace: ${nsId}, org: ${oId}, root: ${nsRoot || '(dev)'}, tier: ${tier || '(none)'}`);
  log(`pty daemon: ${process.env.PTY_DAEMON}`);
  if (nsId === 'default' && tier) {
    logErr(`WARNING: NAMESPACE_ID is "default" in ${tier} tier — possible tenant isolation issue`);
  }
  // mentiko-mcp: generate a shared-secret inbox key on first boot and write
  // the kollabor-engine MCP settings file. In prod this happens automatically
  // on container boot. In dev, .env.local is the source of truth (loaded just
  // above) — we only generate if nothing is set anywhere.
  if (!process.env.MENTIKO_INBOX_KEY) {
    if (isDev) {
      // dev without a key in .env.local — fall back to a predictable value
      // so curl-based smoke tests work; users can override by adding
      // MENTIKO_INBOX_KEY=... to web/.env.local.
      process.env.MENTIKO_INBOX_KEY = 'dev-mcp-smoke-key';
      log(`mentiko-mcp: using default dev inbox key (set MENTIKO_INBOX_KEY in web/.env.local to override)`);
    } else {
      process.env.MENTIKO_INBOX_KEY = crypto.randomBytes(32).toString('hex');
      log(`mentiko-mcp: generated inbox key (len=${process.env.MENTIKO_INBOX_KEY.length})`);
    }
  }
  if (!process.env.INTERNAL_SERVICE_SECRET) {
    process.env.INTERNAL_SERVICE_SECRET = isDev
      ? 'dev-internal-service-secret'
      : crypto.randomBytes(32).toString('hex');
    log(`internal service secret: ${isDev ? 'using dev default' : 'generated'} (len=${process.env.INTERNAL_SERVICE_SECRET.length})`);
  }
  const platformConfig = config.processes.find(process => process.name === 'platform');
  const webPort = resolveManagedWebPort(process.env, platformConfig);
  if (!process.env.WEB_PORT) process.env.WEB_PORT = webPort;
  if (!process.env.PORT && isDev) process.env.PORT = webPort;
  if (!process.env.BETTER_AUTH_URL && isDev) process.env.BETTER_AUTH_URL = `http://localhost:${webPort}`;
  if (!process.env.MENTIKO_WEB_URL) {
    process.env.MENTIKO_WEB_URL = `http://127.0.0.1:${webPort}`;
  }
  if (!process.env.MENTIKO_NAMESPACE_ID) {
    process.env.MENTIKO_NAMESPACE_ID = process.env.NAMESPACE_ID || 'default';
  }
  if (!process.env.MENTIKO_ORG_ID) {
    process.env.MENTIKO_ORG_ID = process.env.ORG_ID || 'default';
  }
  // dev: give mentiko's engine its own kollab config dir, so its token, MCP
  // settings and profiles never overwrite a standalone kollab on this machine.
  // Production (one engine per tenant) keeps ~/.kollab.
  // Only when the installed engine honors KOLLAB_CONFIG_DIR: an older engine
  // would keep writing ~/.kollab while mentiko read the private dir.
  if (isDev && !process.env.KOLLAB_CONFIG_DIR) {
    const devDir = path.join(os.homedir(), '.mentiko', 'kollab');
    if (kollabEngineHonorsConfigDir(devDir)) {
      process.env.KOLLAB_CONFIG_DIR = devDir;
    } else {
      log('kollab engine ignores KOLLAB_CONFIG_DIR (needs a newer kollab); sharing ~/.kollab with any standalone kollab');
    }
  }
  if (process.env.KOLLAB_CONFIG_DIR) log(`kollab config dir: ${process.env.KOLLAB_CONFIG_DIR}`);
  try {
    // Prefer the bundled binary in prod, repo shim in dev
    const mcpBin = fs.existsSync('/opt/mentiko/bin/mentiko-mcp')
      ? '/opt/mentiko/bin/mentiko-mcp'
      : resolveManagedDevMcpShim(process.cwd());
    const registration = registerKollabMentikoMcpServer({ command: mcpBin });
    log(`mentiko-mcp: registered at ${registration.path} (cmd=${mcpBin})`);
  } catch (e: unknown) {
    logErr(`mentiko-mcp settings write failed: ${errorMessage(e)}`);
  }

  // dev mode: if another process-manager is already running, ask it to shut
  // down before we start. Without this, two PMs run side-by-side, each with
  // their own kollabor-engine/worker children, fighting over 7443 etc.
  if (isDev) {
    try { await shutdownPriorPm(); } catch (e: unknown) { logErr(`prior-pm shutdown failed: ${errorMessage(e)}`); }
  }

  // dev mode: clean up only our own stale processes, identified by pid files in
  // our own state dir with a command-line check. Anything else holding a port is
  // someone else's program (e.g. the Kollab desktop engine) and is left alone;
  // startOne reports the holder and refuses to start instead (issue #105).
  if (isDev) {
    const dir = stateDir();
    for (const entry of readPidFiles(dir)) {
      const self = managed.get(entry.name);
      if (self?.pid === entry.pid && self.child) continue; // current run's child
      if (!pidAlive(entry.pid)) { removePidFile(dir, entry.name); continue; }
      if (!recordedPidStillOurs(entry)) {
        log(`stale pid file for ${entry.name} (pid ${entry.pid} is not the process we recorded — no identity match), ignoring`);
        removePidFile(dir, entry.name);
        continue;
      }
      try { killTree(entry.pid, 'SIGTERM'); log(`killed stale own pid ${entry.pid} (${entry.name})`); } catch {}
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && pidAlive(entry.pid)) await sleep(100);
      // re-verify identity before the SIGKILL escalation: the pid may have
      // exited and been recycled during the wait (issue #105 round 2).
      if (pidAlive(entry.pid)) {
        if (recordedPidStillOurs(entry)) {
          try { killTree(entry.pid, 'SIGKILL'); log(`force-killed stale own pid ${entry.pid} (${entry.name})`); } catch {}
        } else {
          log(`stale pid ${entry.pid} (${entry.name}) identity changed during stop, not force-killing`);
        }
        await sleep(200);
      }
      removePidFile(dir, entry.name);
    }
  }

  log('housekeeping done');
}

// -- main --

async function main() {
  log('starting');
  process.on('SIGTERM', () => shutdown());
  process.on('SIGINT', () => shutdown());
  process.on('SIGHUP', () => {});
  // synchronous safety net: if the event loop dies, kill everything
  process.on('exit', () => {
    if (!shuttingDown) return;
    managed.forEach(m => {
      if (m.pid && pidIdentityMatches(m.pid, m.startAt)) {
        try { process.kill(-m.pid, 'SIGKILL'); } catch {} try { process.kill(m.pid, 'SIGKILL'); } catch {}
      }
    });
  });

  configPath = findConfig();
  log(`config: ${configPath}`);
  const config = loadConfig(configPath);
  try { await housekeep(config); } catch (e: unknown) { logErr(`housekeeping failed: ${errorMessage(e)}`); }

  startupOrder = topoSort(config.processes);
  log(`startup order: ${startupOrder.join(' -> ')}`);
  startIpc();
  supervisionTimer = setInterval(() => { void superviseProcesses(); }, POLL_INTERVAL);

  for (const name of startupOrder) {
    if (shuttingDown) break;
    const pc = config.processes.find((p: ProcessConfig) => p.name === name)!;
    log(`starting ${name}...`);
    await startOne(pc, { abortCriticalReadinessTimeout: true });
    if (shuttingDown) break;
    const m = managed.get(name);
    if (m?.status === 'failed' && m.config.critical) {
      logErr(`critical process ${name} failed during startup`);
      exitCode = 1; await shutdown(); return;
    }
  }
  if (!shuttingDown) {
    const failed = [...managed.values()].filter(m => m.status === 'failed');
    if (failed.length) {
      logErr(`degraded: ${failed.length} process(es) not running: ${failed.map(f => f.config.name).join(', ')} (see errors above)`);
    } else {
      log(`all processes running (${managed.size} total)`);
    }
    bootTime = Date.now();
  }
}

main().catch(err => { logErr(`fatal: ${err.message}`); process.exit(1); });
