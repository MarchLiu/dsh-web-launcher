/**
 * Host half of @mars.liu/dsh-web-launcher.
 *
 * Manages the standalone CLI `dsh web` server (the one that serves the user's
 * own web GUI, e.g. http://127.0.0.1:3080 from ~/.dsh/profiles/web) as a
 * detached, isolated process:
 *   - spawned in its own session (setsid on POSIX, a new process group with a
 *     hidden console on Windows) so it survives this Desktop app quitting and
 *     the plugin reloading;
 *   - given a MINIMAL environment built from scratch — never a copy of the
 *     Desktop harness environment, so none of DSH_PROFILE, DSH_SESSION_ID,
 *     DSH_WEB_URL, NODE_COMPILE_CACHE or the Desktop bin dir can leak into the
 *     web process. POSIX children get HOME/SHELL/TERM; Windows children get
 *     USERPROFILE/SystemRoot/ComSpec/PATHEXT/TEMP and their `;` PATH;
 *   - stdout/stderr appended to the configured log file.
 *
 * Every platform default (boot command, PATH prefix, shell, graceful stop
 * window, pid/port inspection tools) is a *fallback*: the installation's own
 * config and DSH_WEB_MANAGER_* environment variables override it, and
 * `status.config.sources` reports which layer won.
 *
 * Surfaces:
 *   - one agent tool `dsh_web` (status | start | stop | restart | logs);
 *   - same-origin, loopback-only JSON routes under /dsh-web-manager/api/* for
 *     the Client panel.
 *
 * Plain Node only: no @deepseek-ai imports, so this loads anywhere the loader
 * can load a plain-JS plugin.
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_ID = 'dsh-web-manager';
const ROUTE_ROOT = '/dsh-web-manager';

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function expandHome(p) {
  if (typeof p !== 'string' || p === '') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * True when the helper command itself could not run — a missing binary, a
 * denied exec (EPERM/EACCES from a sandbox), or a timeout — as opposed to
 * running fine and simply finding nothing (e.g. `ps -p` exit 1 for a dead pid).
 */
function execUnavailable(err) {
  if (!err) return false;
  return err.code === 'ENOENT'
    || err.code === 'EPERM'
    || err.code === 'EACCES'
    || Boolean(err.killed)
    || Boolean(err.signal);
}

/** Run one short helper command; never throws, resolves { err, stdout, stderr }. */
function sh(file, args, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const settle = (err, stdout, stderr) => resolve({
      err,
      stdout: typeof stdout === 'string' ? stdout : '',
      stderr: typeof stderr === 'string' ? stderr : '',
    });
    try {
      execFile(file, args, { timeout: timeoutMs, encoding: 'utf8' }, settle);
    } catch (err) {
      // execFile can throw synchronously when the spawn itself is denied
      // (EPERM under a file sandbox); report it through the same shape so no
      // caller has to guard against a rejection.
      settle(err);
    }
  });
}

async function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// process + port inspection (platform dispatch)
// ---------------------------------------------------------------------------

/** PATH delimiter of a platform, independent of the one this Host runs on. */
export function delimiterOf(platform = process.platform) {
  return platform === 'win32' ? ';' : ':';
}

function systemRoot(env = process.env) {
  return env.SystemRoot || env.WINDIR || 'C:\\Windows';
}

/**
 * Resolve a system helper once. Windows tools are looked up under %SystemRoot%
 * first (a Desktop app can launch with a trimmed PATH), POSIX tools at their
 * usual absolute paths, and the bare name last (execFile then uses PATH).
 */
const binaryCache = new Map();

function systemBinary(name, extraCandidates = []) {
  const key = `${process.platform}:${name}:${extraCandidates.join('|')}`;
  const cached = binaryCache.get(key);
  if (cached) return cached;
  let chosen = name;
  for (const candidate of [...extraCandidates, name]) {
    try {
      if (fs.existsSync(candidate)) {
        chosen = candidate;
        break;
      }
    } catch { /* unreadable candidate: keep looking */ }
  }
  binaryCache.set(key, chosen);
  return chosen;
}

/** First non-empty line of a `ps -p <pid> -o command=` shaped output. */
export function commandFromPs(stdout) {
  return String(stdout ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}

/** The command line out of a PowerShell `Win32_Process.CommandLine` query. */
export function commandFromPowerShell(stdout) {
  return commandFromPs(stdout);
}

/** Basename of an argv token, for both `\` and `/` paths. */
function pathBase(token) {
  return String(token ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
}

/** `lsof … -t`: one pid per line. */
export function listenerPidFromLsof(stdout) {
  for (const line of String(stdout ?? '').split('\n')) {
    const pid = Number.parseInt(line.trim(), 10);
    if (Number.isInteger(pid) && pid > 1) return pid;
  }
  return null;
}

/** Windows `netstat -ano`: `TCP  127.0.0.1:3080  0.0.0.0:0  LISTENING  42704`. */
export function listenerPidFromNetstat(stdout, port) {
  const want = Number(port);
  for (const line of String(stdout ?? '').split('\n')) {
    const match = /^\s*(?:TCP|TCPv6)\s+(\S+)\s+(\S+)\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!match) continue;
    const local = match[1];
    if (Number(local.slice(local.lastIndexOf(':') + 1)) !== want) continue;
    const pid = Number.parseInt(match[3], 10);
    if (Number.isInteger(pid) && pid > 1) return pid;
  }
  return null;
}

/** Linux `netstat -tlnp`: `tcp 0 0 127.0.0.1:3080 0.0.0.0:* LISTEN 42704/node`. */
export function listenerPidFromLinuxNetstat(stdout, port) {
  const want = Number(port);
  for (const line of String(stdout ?? '').split('\n')) {
    if (!/LISTEN/i.test(line)) continue;
    const tokens = line.trim().split(/\s+/);
    const local = tokens.find((token) => /:\d+$/.test(token));
    if (!local) continue;
    if (Number(local.slice(local.lastIndexOf(':') + 1)) !== want) continue;
    const match = /^(\d+)\//.exec(tokens[tokens.length - 1] ?? '');
    if (match) return Number.parseInt(match[1], 10);
  }
  return null;
}

/** `ss -tlnp`: `LISTEN … 127.0.0.1:3080 … users:(("node",pid=42704,fd=20))`. */
export function listenerPidFromSs(stdout, port) {
  const want = Number(port);
  for (const line of String(stdout ?? '').split('\n')) {
    if (!/LISTEN/i.test(line)) continue;
    const local = line.trim().split(/\s+/).find((token) => /:\d+$/.test(token));
    if (!local) continue;
    if (Number(local.slice(local.lastIndexOf(':') + 1)) !== want) continue;
    const match = /pid=(\d+)/.exec(line);
    if (match) return Number.parseInt(match[1], 10);
  }
  return null;
}

/** A pid printed by a PowerShell query, one per line. */
function firstPidFromLines(stdout) {
  for (const line of String(stdout ?? '').split('\n')) {
    const pid = Number.parseInt(line.trim(), 10);
    if (Number.isInteger(pid) && pid > 1) return pid;
  }
  return null;
}

/**
 * Command line of one pid. `known: false` means the inspection tool itself
 * could not run, so the command line is unknown rather than empty — callers
 * degrade instead of concluding "not ours".
 *
 * Per platform: `ps` on POSIX; Windows has no `ps` and current Windows ships no
 * `wmic`, so a Win32_Process query through PowerShell. Results are cached
 * briefly: the panel polls, and a cold PowerShell start costs several hundred
 * milliseconds.
 */
const COMMAND_TTL_MS = 15_000;
const commandCache = new Map();

async function commandOfPid(pid) {
  const cached = commandCache.get(pid);
  if (cached && Date.now() - cached.at < COMMAND_TTL_MS) return cached.value;
  let value;
  if (process.platform === 'win32') {
    const powershell = systemBinary('powershell.exe', [
      path.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ]);
    // Single quotes inside the script keep the argument free of embedded `"`,
    // which CreateProcess quoting would otherwise mangle.
    const script = `(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`;
    const { err, stdout } = await sh(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      15_000,
    );
    value = { command: commandFromPowerShell(stdout), known: !execUnavailable(err) };
  } else {
    const ps = systemBinary('ps', ['/bin/ps', '/usr/bin/ps']);
    const { err, stdout } = await sh(ps, ['-p', String(pid), '-o', 'command=']);
    value = { command: commandFromPs(stdout), known: !execUnavailable(err) };
  }
  if (value.known) commandCache.set(pid, { at: Date.now(), value });
  else commandCache.delete(pid);
  return value;
}

/** argv[0] basenames that really are the `dsh` CLI entry (never dsh-desktop / dsh-*). */
const DSH_ENTRY = /^dsh(?:\.(?:c|m)?js|\.(?:cmd|ps1|bat|exe))?$/i;
/** npm/Windows installs run the package entry directly: `node …\dsh\lib\bin.js web`. */
const DSH_PACKAGE_ENTRY = /^bin\.(?:c|m)?js$/i;

function tokenIsDshEntry(token) {
  const base = pathBase(token);
  if (DSH_ENTRY.test(base)) return true;
  if (!DSH_PACKAGE_ENTRY.test(base)) return false;
  const normalized = String(token).replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/node_modules/@deepseek-ai/dsh/')
    || normalized.includes('@deepseek-ai/dsh/lib/');
}

/**
 * Only a process whose argv really is a `dsh web` boot is ever signalled.
 *
 * Matches on the parsed argv rather than on a loose word pair: the entry token
 * must be `dsh` (or one of its script/shim names — `dsh.js`, `dsh.cmd`,
 * `dsh.ps1`, `dsh.exe`, …), and its first non-flag argument must be `web`.
 * A package entry is accepted only inside `@deepseek-ai/dsh`: that covers the
 * Windows install line `node …\@deepseek-ai\dsh\lib\bin.js web --no-open`
 * without accepting an unrelated `bin.js`. Neighbours such as
 * `dsh-desktop … web`, `dsh-web-manager … web` or this plugin's own
 * `…\dsh-web-launcher\index.js web` are rejected. Failing closed is
 * deliberate: a false negative only refuses a takeover, a false positive kills
 * an unrelated process.
 */
function looksLikeDshWeb(cmd) {
  if (typeof cmd !== 'string' || cmd === '') return false;
  const argv = cmd.trim().split(/\s+/).map((token) => token.replace(/^["']+|["']+$/g, ''));
  for (let i = 0; i < argv.length - 1; i++) {
    if (!tokenIsDshEntry(argv[i])) continue;
    for (let j = i + 1; j < argv.length; j++) {
      if (argv[j].startsWith('-')) continue; // global flags before the subcommand
      if (argv[j] === 'web') return true;
      break; // first non-flag argument is another subcommand
    }
  }
  return false;
}

/**
 * Pid listening on `port`, per platform: `lsof`, then `ss`, then `netstat` on
 * POSIX; `netstat -ano`, then a PowerShell Get-NetTCPConnection query on
 * Windows. `known: false` means no inspection tool could run at all, so "no
 * listener" must not be concluded from a null pid.
 */
async function listenerPidOf(port) {
  if (process.platform === 'win32') {
    const netstat = systemBinary('netstat.exe', [path.join(systemRoot(), 'System32', 'netstat.exe')]);
    const netstatOut = await sh(netstat, ['-ano', '-p', 'tcp'], 15_000);
    if (!execUnavailable(netstatOut.err)) {
      return { pid: listenerPidFromNetstat(netstatOut.stdout, port), known: true };
    }
    const powershell = systemBinary('powershell.exe', [
      path.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ]);
    const script = `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue).OwningProcess`;
    const { err, stdout } = await sh(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      15_000,
    );
    if (!execUnavailable(err)) return { pid: firstPidFromLines(stdout), known: true };
    return { pid: null, known: false };
  }
  const lsof = systemBinary('lsof', ['/usr/sbin/lsof', '/usr/bin/lsof', '/sbin/lsof']);
  const lsofOut = await sh(lsof, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], 10_000);
  if (!execUnavailable(lsofOut.err)) return { pid: listenerPidFromLsof(lsofOut.stdout), known: true };
  const ss = systemBinary('ss', ['/usr/sbin/ss', '/sbin/ss', '/usr/bin/ss']);
  const ssOut = await sh(ss, ['-tlnp'], 10_000);
  if (!execUnavailable(ssOut.err)) return { pid: listenerPidFromSs(ssOut.stdout, port), known: true };
  const netstat = systemBinary('netstat', ['/usr/bin/netstat', '/bin/netstat', '/usr/sbin/netstat', '/sbin/netstat']);
  const netstatOut = await sh(netstat, ['-tlnp'], 10_000);
  if (!execUnavailable(netstatOut.err)) {
    return { pid: listenerPidFromLinuxNetstat(netstatOut.stdout, port), known: true };
  }
  return { pid: null, known: false };
}

function portProbe(cfg, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: cfg.host, port: cfg.port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function httpProbe(cfg, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const request = http.request(
      { host: cfg.host, port: cfg.port, path: '/', method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve({ listening: true, httpStatus: res.statusCode ?? null });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve({ listening: true, httpStatus: null });
    });
    request.on('error', () => resolve({ listening: false, httpStatus: null }));
    request.end();
  });
}

// ---------------------------------------------------------------------------
// configuration: platform defaults + installation overrides
// ---------------------------------------------------------------------------

/**
 * Per-platform fallbacks. Every value here is a *default*: an installation
 * overrides it either from the plugin config (its loader patch layer, i.e.
 * `cordis.patch.yml` → `config`) or from `DSH_WEB_MANAGER_*` environment
 * variables. Nothing below is authoritative — `defaultConfig` layers the three
 * sources and records which one won in `sources`.
 */
const PLATFORM_DEFAULTS = {
  darwin: {
    nodeCandidates: ['/opt/homebrew/bin/node', '/usr/local/bin/node'],
    dshCandidates: [
      '/opt/homebrew/bin/dsh',
      '/usr/local/bin/dsh',
      '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    ],
    pathPrefix: '/opt/homebrew/bin',
    shell: '/bin/zsh',
    graceMs: 12_000,
  },
  linux: {
    nodeCandidates: ['/usr/local/bin/node', '/usr/bin/node'],
    dshCandidates: [
      '/usr/local/bin/dsh',
      '/usr/bin/dsh',
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      '/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    ],
    pathPrefix: '/usr/local/bin',
    shell: '/bin/bash',
    graceMs: 12_000,
  },
  win32: {
    // Filled from the environment: there is no fixed install prefix.
    nodeCandidates: [],
    dshCandidates: [],
    pathPrefix: '',
    // Windows has no `$SHELL`; the child gets %ComSpec% instead.
    shell: null,
    // A console process has no window to close gracefully, so a long grace
    // window only delays the inevitable taskkill /F.
    graceMs: 3_000,
  },
};

/** FreeBSD/OpenBSD and friends keep the POSIX shape. */
function platformSpec(platform) {
  return PLATFORM_DEFAULTS[platform] ?? PLATFORM_DEFAULTS.linux;
}

function windowsNodeCandidates(env) {
  const programFiles = env.ProgramFiles || env.ProgramW6432 || 'C:\\Program Files';
  const home = env.USERPROFILE || os.homedir();
  return [
    path.join(programFiles, 'nodejs', 'node.exe'),
    path.join(home, 'scoop', 'apps', 'nodejs', 'current', 'node.exe'),
    path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'nodejs', 'node.exe'),
  ];
}

function windowsDshCandidates(env) {
  const home = env.USERPROFILE || os.homedir();
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || env.ProgramW6432 || 'C:\\Program Files';
  const programData = env.ProgramData || 'C:\\ProgramData';
  const entry = (...prefix) => path.join(...prefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  return [
    entry(appData, 'npm'),
    entry(localAppData, 'npm'),
    entry(programFiles, 'nodejs'),
    entry(programData, 'npm'),
    entry(home, 'scoop', 'persist', 'nodejs', 'npm'),
  ];
}

/**
 * The boot command for this platform, discovered instead of hardcoded:
 * the `dsh` CLI where the platform installs it (`dsh` on POSIX, the package
 * entry `…\@deepseek-ai\dsh\lib\bin.js` on Windows) plus the Node binary that
 * should run it. `internals` exists for tests (platform/env/exists/execPath).
 */
export function resolveCommand(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? ((candidate) => {
    try { return fs.existsSync(candidate); } catch { return false; }
  });
  const spec = platformSpec(platform);
  // Under Electron `process.execPath` is the Desktop binary, never node.
  const electron = options.electron ?? Boolean(process.versions?.electron);
  const execPath = options.execPath ?? process.execPath;
  const windows = platform === 'win32';
  const nodeCandidates = windows ? windowsNodeCandidates(env) : spec.nodeCandidates;
  const nodes = electron ? nodeCandidates : [...nodeCandidates, execPath];
  const node = nodes.find((candidate) => candidate && exists(candidate)) ?? null;
  const dshScript = (windows ? windowsDshCandidates(env) : spec.dshCandidates).find((candidate) => exists(candidate)) ?? null;
  if (dshScript && node) return [node, dshScript, 'web', '--no-open'];
  if (dshScript && !windows) return [dshScript, 'web', '--no-open'];
  // Last resort: whatever `dsh` the child's PATH resolves.
  return ['dsh', 'web', '--no-open'];
}

const ENV_PREFIX = 'DSH_WEB_MANAGER_';

/** `DSH_WEB_MANAGER_*` overrides. Empty values count as unset. */
function readEnvOverrides(env) {
  const overrides = {};
  const read = (name) => {
    const raw = env[`${ENV_PREFIX}${name}`];
    return typeof raw === 'string' && raw !== '' ? raw : undefined;
  };
  const json = (name) => {
    const raw = read(name);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw);
    } catch (err) {
      console.error(`[dsh-web-manager] ignoring ${ENV_PREFIX}${name}: ${err?.message ?? err}`);
      return undefined;
    }
  };
  const strings = {
    name: 'NAME',
    host: 'HOST',
    dshHome: 'DSH_HOME',
    profileDir: 'PROFILE_DIR',
    logFile: 'LOG_FILE',
    pidFile: 'PID_FILE',
    entryFile: 'ENTRY_FILE',
    pathPrefix: 'PATH_PREFIX',
    shell: 'SHELL',
  };
  for (const [key, envName] of Object.entries(strings)) {
    const value = read(envName);
    if (value !== undefined) overrides[key] = value;
  }
  const port = read('PORT');
  if (port !== undefined) overrides.port = port;
  const graceMs = read('GRACE_MS');
  if (graceMs !== undefined) overrides.graceMs = graceMs;
  const readyTimeoutMs = read('READY_TIMEOUT_MS');
  if (readyTimeoutMs !== undefined) overrides.readyTimeoutMs = readyTimeoutMs;
  const takeover = read('ALLOW_FOREIGN_TAKEOVER');
  if (takeover !== undefined) overrides.allowForeignTakeover = !/^(?:0|false|no|off)$/i.test(takeover);
  const npmPackage = read('NPM_PACKAGE');
  if (npmPackage !== undefined) overrides.npmPackage = npmPackage;
  const npmRegistry = read('NPM_REGISTRY');
  if (npmRegistry !== undefined) overrides.npmRegistry = npmRegistry;
  const registryTimeoutMs = read('REGISTRY_TIMEOUT_MS');
  if (registryTimeoutMs !== undefined) overrides.registryTimeoutMs = registryTimeoutMs;
  const command = json('COMMAND');
  if (Array.isArray(command)) overrides.command = command;
  const extraEnv = json('EXTRA_ENV');
  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) overrides.extraEnv = extraEnv;
  return overrides;
}

/**
 * Layered configuration: **plugin config > `DSH_WEB_MANAGER_*` env > platform
 * default**. A provided value always wins, including `''` (which disables a
 * PATH prefix) and `false`; only a wrong type falls through to the next layer.
 *
 * `sources` records the winning layer per key, so `status` can show why a
 * command or path looks the way it does. `internals` exists for tests.
 */
export function defaultConfig(user = {}, internals = {}) {
  const platform = internals.platform ?? process.platform;
  const env = internals.env ?? process.env;
  const spec = platformSpec(platform);
  const overrides = readEnvOverrides(env);
  const given = user && typeof user === 'object' && !Array.isArray(user) ? user : {};
  const sources = {};

  const text = (key, userValue, envValue, platformValue, { trim = false } = {}) => {
    for (const [value, source] of [[userValue, 'config'], [envValue, 'env']]) {
      if (typeof value !== 'string') continue;
      sources[key] = source;
      return trim ? value.trim() : value;
    }
    sources[key] = 'platform';
    return platformValue;
  };
  const number = (key, userValue, envValue, min, max, platformValue) => {
    for (const [value, source] of [[userValue, 'config'], [envValue, 'env']]) {
      if (value === undefined || value === null || value === '') continue;
      sources[key] = source;
      return clampInt(value, min, max, platformValue);
    }
    sources[key] = 'platform';
    return platformValue;
  };

  const name = text('name', given.name, overrides.name, 'dsh web', { trim: true }) || 'dsh web';
  const port = number('port', given.port, overrides.port, 1, 65_535, 3080);
  const host = text('host', given.host, overrides.host, '127.0.0.1', { trim: true }) || '127.0.0.1';
  // The Host's own DSH_HOME is a hint, not a rule: it is the home the Desktop
  // app is running under, which is normally the one the user wants.
  const hostHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : path.join(os.homedir(), '.dsh');
  const dshHome = expandHome(text('dshHome', given.dshHome, overrides.dshHome, hostHome));
  const profileDir = expandHome(text('profileDir', given.profileDir, overrides.profileDir, path.join(dshHome, 'profiles', 'web')));
  const logFile = expandHome(text('logFile', given.logFile, overrides.logFile, path.join(dshHome, 'logs', `dsh-web-${port}.log`)));
  const pidFile = expandHome(text('pidFile', given.pidFile, overrides.pidFile, path.join(dshHome, 'run', `dsh-web-manager-${port}.pid`)));
  // Last proven `?token=` entry address, kept outside the pid file so it
  // survives Stop, Desktop restarts and log growth. Never used for identity.
  const entryFile = expandHome(text('entryFile', given.entryFile, overrides.entryFile, path.join(dshHome, 'run', `dsh-web-manager-${port}.entry.json`)));

  const usableCommand = (value) => Array.isArray(value)
    && value.length > 0
    && value.every((part) => typeof part === 'string' && part !== '');
  let command;
  if (usableCommand(given.command)) {
    command = given.command.slice();
    sources.command = 'config';
  } else if (usableCommand(overrides.command)) {
    command = overrides.command.slice();
    sources.command = 'env';
  } else {
    command = resolveCommand({ platform, env, exists: internals.exists, electron: internals.electron, execPath: internals.execPath });
    sources.command = 'platform';
  }

  // The PATH prefix is where the booted Node binary lives, so a resolved boot
  // command carries its own prefix; a relative command falls back to the
  // platform's usual bin directory. Windows commands need win32 path semantics
  // even when the Host itself runs on POSIX (tests and remote management).
  const pathOf = platform === 'win32' ? path.win32 : path.posix;
  const head = typeof command[0] === 'string' && pathOf.isAbsolute(command[0]) ? pathOf.dirname(command[0]) : spec.pathPrefix;
  const pathPrefix = text('pathPrefix', given.pathPrefix, overrides.pathPrefix, head);
  const extraEnv = {
    ...(overrides.extraEnv ?? {}),
    ...(given.extraEnv && typeof given.extraEnv === 'object' && !Array.isArray(given.extraEnv) ? given.extraEnv : {}),
  };

  return {
    name,
    port,
    host,
    dshHome,
    profileDir,
    logFile,
    pidFile,
    entryFile,
    command,
    pathPrefix,
    extraEnv,
    allowForeignTakeover: typeof given.allowForeignTakeover === 'boolean'
      ? given.allowForeignTakeover
      : (typeof overrides.allowForeignTakeover === 'boolean' ? overrides.allowForeignTakeover : true),
    readyTimeoutMs: number('readyTimeoutMs', given.readyTimeoutMs, overrides.readyTimeoutMs, 5_000, 300_000, 90_000),
    graceMs: number('graceMs', given.graceMs, overrides.graceMs, 0, 120_000, spec.graceMs),
    shell: text('shell', given.shell, overrides.shell, spec.shell),
    platform,
    pathDelimiter: delimiterOf(platform),
    // npm coordinates of the CLI being managed; override both for a fork or a
    // private mirror.
    npmPackage: text('npmPackage', given.npmPackage, overrides.npmPackage, '@deepseek-ai/dsh', { trim: true }),
    npmRegistry: text('npmRegistry', given.npmRegistry, overrides.npmRegistry, 'https://registry.npmjs.org', { trim: true }),
    registryTimeoutMs: number('registryTimeoutMs', given.registryTimeoutMs, overrides.registryTimeoutMs, 1_000, 30_000, 8_000),
    sources,
  };
}

/** Variables a Windows child needs to run Node and spawn its own tools. */
const WINDOWS_ENV_KEYS = [
  'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP',
  'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
];

/**
 * The isolated environment handed to the spawned web server. Built from
 * scratch — `process.env` is never spread — so nothing from the Desktop
 * harness (DSH_PROFILE, DSH_SESSION_ID, DSH_WEB_URL, DSH_SHELL, the
 * dsh-desktop bin dir on PATH, NODE_COMPILE_CACHE, ...) can leak in.
 *
 * Per platform: POSIX gets HOME/SHELL/TERM, Windows gets the userprofile and
 * %ComSpec% family plus its `;` PATH delimiter. `internals` exists for tests.
 */
export function buildIsolatedEnv(cfg, internals = {}) {
  const platform = internals.platform ?? cfg.platform ?? process.platform;
  const hostEnv = internals.env ?? process.env;
  const delimiter = delimiterOf(platform);
  const windows = platform === 'win32';
  const seen = new Set();
  const segments = String(hostEnv.PATH ?? hostEnv.Path ?? '')
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => {
      if (!segment) return false;
      if (/dsh[- ]?desktop/i.test(segment)) return false;
      if (/desktop\.app/i.test(segment)) return false;
      const key = windows ? segment.toLowerCase() : segment;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const prefix = typeof cfg.pathPrefix === 'string' ? cfg.pathPrefix.trim() : '';
  if (prefix) {
    const key = windows ? prefix.toLowerCase() : prefix;
    if (!seen.has(key)) segments.unshift(prefix);
  }
  const home = windows
    ? (hostEnv.USERPROFILE || os.homedir())
    : os.homedir();
  const env = {
    HOME: home,
    PATH: segments.join(delimiter),
    DSH_HOME: cfg.dshHome,
    LANG: hostEnv.LANG || 'en_US.UTF-8',
    TERM: 'xterm-256color',
  };
  if (windows) {
    for (const key of WINDOWS_ENV_KEYS) {
      const value = hostEnv[key];
      if (typeof value === 'string' && value !== '') env[key] = value;
    }
    if (!env.USERPROFILE) env.USERPROFILE = home;
    if (!env.SystemRoot) env.SystemRoot = systemRoot(hostEnv);
    if (!env.ComSpec) env.ComSpec = path.join(env.SystemRoot, 'System32', 'cmd.exe');
    if (!env.PATHEXT) env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
    if (!env.TEMP) env.TEMP = os.tmpdir();
    if (!env.TMP) env.TMP = env.TEMP;
  } else if (typeof cfg.shell === 'string' && cfg.shell !== '') {
    env.SHELL = cfg.shell;
  }
  for (const [key, value] of Object.entries(cfg.extraEnv ?? {})) {
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

// ---------------------------------------------------------------------------
// log + pidfile
// ---------------------------------------------------------------------------

async function appendMarker(cfg, text) {
  const line = `\n===== [${PLUGIN_ID}] ${text} at ${new Date().toISOString()} =====\n`;
  await fsp.mkdir(path.dirname(cfg.logFile), { recursive: true }).catch(() => {});
  await fsp.appendFile(cfg.logFile, line).catch(() => {});
}

async function tailLog(cfg, { lines = 200, grep } = {}) {
  const want = clampInt(lines, 1, 2000, 200);
  const result = { path: cfg.logFile, exists: false, size: 0, truncated: false, grep: grep || null, returned: 0, lines: [] };
  let stat;
  try {
    stat = await fsp.stat(cfg.logFile);
  } catch {
    return result;
  }
  result.exists = true;
  result.size = stat.size;
  const maxBytes = 1_000_000;
  const length = Math.min(stat.size, maxBytes);
  const start = stat.size - length;
  const handle = await fsp.open(cfg.logFile, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    let text = buffer.toString('utf8');
    result.truncated = stat.size > maxBytes;
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    let all = text.split('\n');
    if (all.length && all[all.length - 1] === '') all.pop();
    if (grep) {
      const needle = String(grep).toLowerCase();
      all = all.filter((line) => line.toLowerCase().includes(needle));
    }
    const out = all.slice(-want);
    result.returned = out.length;
    result.lines = out;
    return result;
  } finally {
    await handle.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// access URL: discover it, prove it, remember it
// ---------------------------------------------------------------------------

const ACCESS_URL_RE = /https?:\/\/[^\s'"<>]+[?&]token=[A-Za-z0-9_-]+/g;

/**
 * A `?token=` URL is only usable for *this* target: same port, loopback (or the
 * configured host). Old tokens from a previous boot or another port are noise.
 */
function accessUrlMatchesTarget(raw, cfg) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return (loopback || host === cfg.host) && port === cfg.port;
}

/** Token URLs in a text blob, newest first, scoped to the configured target. */
export function parseAccessUrls(text, cfg) {
  if (typeof text !== 'string' || text === '') return [];
  const seen = new Set();
  const out = [];
  for (const match of text.matchAll(ACCESS_URL_RE)) {
    const raw = match[0].replace(/[),.;\]}]+$/, ''); // log punctuation is not part of the token
    if (!accessUrlMatchesTarget(raw, cfg)) continue;
    let normalized;
    try {
      normalized = new URL(raw).toString();
    } catch {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.reverse(); // later log line == newer boot
}

/** Read at most the last `maxBytes` of a file, starting on a line boundary. */
async function readTailText(file, maxBytes) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return null;
  }
  const length = Math.min(stat.size, maxBytes);
  if (length <= 0) return { text: '', size: stat.size };
  const start = stat.size - length;
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { text, size: stat.size };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * The URL printed at boot can scroll arbitrarily far back: verbose `dsh web`
 * sessions easily push it past any fixed line count. Widening the byte window
 * step by step finds it without reading a huge log on every poll, and the
 * result is then persisted (see `writeEntry`) so later polls need no scan.
 */
async function accessUrlCandidates(cfg) {
  for (const bytes of [1_000_000, 4_000_000, 16_000_000]) {
    const tail = await readTailText(cfg.logFile, bytes);
    if (!tail) return [];
    const found = parseAccessUrls(tail.text, cfg);
    if (found.length) return found.slice(0, 8);
    if (tail.size <= bytes) break;
  }
  return [];
}

/**
 * Ask the live server whether it accepts this token: `dsh web` answers a valid
 * token with a 303 (plus a session cookie) and a stale one with 401. That is
 * what makes the panel's URL the *current* one instead of merely the last one
 * that happened to be logged. The probe is a loopback GET per status poll, so
 * no result is cached — a cached "still valid" could hide a restart that
 * replaced the token.
 */
function probeAccessUrl(cfg, rawUrl, timeoutMs = 1500) {
  if (!accessUrlMatchesTarget(rawUrl, cfg)) return Promise.resolve(false);
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Promise.resolve(false);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const request = http.request({
      host,
      port: cfg.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      const code = res.statusCode ?? 0;
      done(code >= 200 && code < 400);
    });
    request.on('timeout', () => { request.destroy(); done(false); });
    request.on('error', () => done(false));
    request.end();
  });
}

/**
 * Verification results for `?token=` URLs, keyed by server process and full
 * URL (the token is part of the URL).
 *
 * A valid token GET is not a read-only health check: `dsh web` answers it with
 * a 303 and persists a fresh browser login for that exchange (a new
 * device-credential row). Probing the same URL on every status poll therefore
 * made that ledger grow once per poll. A launch token belongs to exactly one
 * server process, so the answer for one (pid, URL) pair cannot change while
 * that process lives: ask once and remember it. A restart changes the pid and
 * the token, which is exactly what invalidates the verdict. Even a timed-out
 * probe is cached, because the exchange may still complete server-side and
 * mint the login after the client gave up.
 */
const accessUrlVerdicts = new Map();
const ACCESS_URL_VERDICT_LIMIT = 64;

async function accessUrlUsable(cfg, url, pid) {
  const key = `${pid ?? 'unknown'}\n${url}`;
  const known = accessUrlVerdicts.get(key);
  if (known !== undefined) return known;
  const ok = await probeAccessUrl(cfg, url);
  accessUrlVerdicts.set(key, ok);
  if (accessUrlVerdicts.size > ACCESS_URL_VERDICT_LIMIT) {
    accessUrlVerdicts.delete(accessUrlVerdicts.keys().next().value);
  }
  return ok;
}

/**
 * A boot line in the tail that is newer than the remembered URL. The full log
 * is only scanned when no verified entry exists; this small tail check keeps
 * status cheap while still noticing a token replacement that kept the same
 * listener pid.
 */
async function newerLoggedAccessUrl(cfg, currentUrl) {
  const tail = await readTailText(cfg.logFile, 64 * 1024);
  if (!tail?.text) return null;
  const [newest] = parseAccessUrls(tail.text, cfg);
  return newest && newest !== currentUrl ? newest : null;
}

function entryFileIsUsable(data, cfg) {
  return Boolean(data)
    && typeof data.url === 'string'
    && accessUrlMatchesTarget(data.url, cfg)
    && (data.pid == null || Number.isInteger(data.pid));
}

async function readEntry(cfg) {
  try {
    const data = JSON.parse(await fsp.readFile(cfg.entryFile, 'utf8'));
    if (!entryFileIsUsable(data, cfg)) return null;
    return {
      url: data.url,
      pid: Number.isInteger(data.pid) ? data.pid : null,
      seenAt: typeof data.seenAt === 'string' ? data.seenAt : null,
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort owner-only access for a file that carries a bearer token.
 * POSIX uses the 0600 mode; Windows has no mode bits, so the inherited ACL is
 * replaced with a single grant for the current user (a no-op if icacls is
 * unavailable — the memo still works, it is just not locked down).
 */
async function restrictToOwner(file) {
  try {
    if (process.platform !== 'win32') {
      await fsp.chmod(file, 0o600);
      return;
    }
    const user = process.env.USERNAME;
    if (!user) return;
    const icacls = systemBinary('icacls.exe', [path.join(systemRoot(), 'System32', 'icacls.exe')]);
    await sh(icacls, [file, '/inheritance:r', '/grant:r', `${user}:F`], 15_000);
  } catch { /* permissions are a nicety here, never a failure */ }
}

async function writeEntry(cfg, { url, pid }) {
  try {
    await fsp.mkdir(path.dirname(cfg.entryFile), { recursive: true });
    const body = `${JSON.stringify({
      url,
      pid: Number.isInteger(pid) ? pid : null,
      port: cfg.port,
      seenAt: new Date().toISOString(),
    })}\n`;
    // The file carries a live bearer token; keep it owner-only.
    await fsp.writeFile(cfg.entryFile, body, { mode: 0o600 });
    await restrictToOwner(cfg.entryFile);
  } catch (err) {
    // Losing the memo only costs a log rescan next time; never fail status.
    console.error(`[dsh-web-manager] could not persist entry file ${cfg.entryFile}: ${err?.message ?? err}`);
  }
}

/**
 * Best current entry URL and whether it belongs to a live server.
 *
 * Order: a verified URL tied to the current pid -> the newest verified URL in
 * the log -> the remembered URL (unverified) -> the newest logged URL
 * (unverified). The last two are kept so the panel still offers something to
 * click when the server is down or the probe is degraded.
 */
async function resolveReadyUrl(cfg, { listening, pid } = {}) {
  const entry = await readEntry(cfg);
  if (!listening) {
    return entry
      ? { url: entry.url, live: false, source: 'entry', at: entry.seenAt }
      : { url: null, live: false, source: null, at: null };
  }
  if (entry?.url && (pid == null || entry.pid == null || entry.pid === pid)) {
    if (await accessUrlUsable(cfg, entry.url, pid)) {
      if (entry.pid == null && Number.isInteger(pid)) await writeEntry(cfg, { url: entry.url, pid });
      const newer = await newerLoggedAccessUrl(cfg, entry.url);
      if (newer && await accessUrlUsable(cfg, newer, pid)) {
        await writeEntry(cfg, { url: newer, pid });
        return { url: newer, live: true, source: 'log', at: new Date().toISOString() };
      }
      return { url: entry.url, live: true, source: 'entry', at: entry.seenAt };
    }
  }
  const candidates = await accessUrlCandidates(cfg);
  for (const url of candidates) {
    if (!(await accessUrlUsable(cfg, url, pid))) continue;
    await writeEntry(cfg, { url, pid });
    return { url, live: true, source: 'log', at: new Date().toISOString() };
  }
  if (entry?.url) return { url: entry.url, live: false, source: 'entry', at: entry.seenAt };
  if (candidates[0]) return { url: candidates[0], live: false, source: 'log', at: null };
  return { url: null, live: false, source: null, at: null };
}

/** Wait briefly after readiness for the boot line to print and be verified. */
async function ensureReadyUrl(cfg, pid, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const entry = await readEntry(cfg);
    if (entry?.url && (entry.pid == null || entry.pid === pid) && await accessUrlUsable(cfg, entry.url, pid)) {
      if (entry.pid == null) await writeEntry(cfg, { url: entry.url, pid });
      return entry.url;
    }
    for (const url of await accessUrlCandidates(cfg)) {
      if (await accessUrlUsable(cfg, url, pid)) {
        await writeEntry(cfg, { url, pid });
        return url;
      }
    }
    if (Date.now() >= deadline) return null;
    await delay(1000);
  }
}

async function readPidFile(cfg) {
  try {
    const raw = await fsp.readFile(cfg.pidFile, 'utf8');
    const data = JSON.parse(raw);
    if (Number.isInteger(data?.pid)) return data;
  } catch { /* missing or corrupt */ }
  return null;
}

async function writePidFile(cfg, pid) {
  await fsp.mkdir(path.dirname(cfg.pidFile), { recursive: true });
  await fsp.writeFile(cfg.pidFile, `${JSON.stringify({ pid, startedAt: new Date().toISOString(), command: cfg.command })}\n`);
}

async function removePidFile(cfg) {
  await fsp.rm(cfg.pidFile, { force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------
// recent start outcome
// ---------------------------------------------------------------------------

/**
 * In-memory outcome of the last start attempt, keyed by target. It exists so
 * the panel can paint three distinct states — running / stopped / start
 * failed — instead of only "listening yes/no": a failed start leaves no
 * process behind, so without this record it would be indistinguishable from a
 * deliberate stop. Cleared as soon as the server is seen running or stopped.
 */
const startOutcomes = new Map();

function outcomeKey(cfg) {
  return `${cfg.host}:${cfg.port}`;
}

function outcomeOf(cfg) {
  const key = outcomeKey(cfg);
  let entry = startOutcomes.get(key);
  if (!entry) {
    entry = { lastStart: null };
    startOutcomes.set(key, entry);
  }
  return entry;
}

function clearStartOutcome(cfg) {
  outcomeOf(cfg).lastStart = null;
}

function recordStartOutcome(cfg, result) {
  const ok = result?.ready === true;
  const reason = result?.reason ?? (result?.exited ? 'exited' : ok ? 'ready' : 'unknown');
  outcomeOf(cfg).lastStart = {
    at: new Date().toISOString(),
    ok,
    action: result?.action ?? 'start',
    reason,
    detail: result?.detail ?? null,
    exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
  };
}

/**
 * The single place that turns probe data + the last start outcome into the
 * panel's canonical state. Also drops a stale failure the first time the
 * server is observed listening, so an external boot supersedes it.
 */
function applyRuntimeState(cfg, status) {
  const listening = Boolean(status.listening);
  const entry = outcomeOf(cfg);
  if (listening && entry.lastStart && !entry.lastStart.ok) entry.lastStart = null;
  const failure = !listening
    ? (entry.lastStart && entry.lastStart.ok === false
      ? entry.lastStart
      : status.managed
        ? {
          at: null,
          ok: false,
          action: 'start',
          reason: 'exited',
          detail: null,
          exitCode: null,
        }
        : null)
    : null;
  return {
    ...status,
    state: listening ? (status.foreign ? 'foreign' : 'running') : failure ? 'failed' : 'stopped',
    failure,
    lastStart: entry.lastStart ?? null,
  };
}

// ---------------------------------------------------------------------------
// manager operations
// ---------------------------------------------------------------------------

async function statusOf(cfg) {
  const [probe, portLookup, pidRecord] = await Promise.all([httpProbe(cfg), listenerPidOf(cfg.port), readPidFile(cfg)]);
  const listenerPid = portLookup.pid;
  const degraded = [];
  // `listenerPidOf` tells "no listener" (pid null, known) from "could not look"
  // (known false). Without that distinction a missing netstat/lsof would read
  // as an empty port and a foreign server would quietly become invisible.
  if (!portLookup.known) degraded.push('port-inspection');
  let managed = null;
  if (pidRecord) {
    if (await processAlive(pidRecord.pid)) {
      const { command, known } = await commandOfPid(pidRecord.pid);
      if (!known && !degraded.includes('process-inspection')) degraded.push('process-inspection');
      // Two independent ways to accept our own process, because only *foreign*
      // processes need the strict argv match:
      //   - command inspection is unavailable: the pidfile is our own claim and
      //     the pid is alive;
      //   - the pidfile's pid is the port's listener: this plugin spawned it,
      //     even if its argv is exotic enough for looksLikeDshWeb to decline.
      const ownsPort = listenerPid !== null && listenerPid === pidRecord.pid;
      if (!known || ownsPort || looksLikeDshWeb(command)) {
        managed = { pid: pidRecord.pid, startedAt: pidRecord.startedAt ?? null, command: pidRecord.command ?? cfg.command };
      }
    } else {
      await removePidFile(cfg); // stale record, the process is gone
    }
  }
  let listener = null;
  if (listenerPid) {
    const { command, known } = await commandOfPid(listenerPid);
    if (!known && !degraded.includes('process-inspection')) degraded.push('process-inspection');
    listener = { pid: listenerPid, command };
  }
  const foreign = Boolean(probe.listening && (!managed || (listener && listener.pid !== managed.pid)));
  const env = buildIsolatedEnv(cfg);
  const ready = await resolveReadyUrl(cfg, { listening: probe.listening, pid: managed?.pid ?? listener?.pid ?? null });
  return applyRuntimeState(cfg, {
    ok: true,
    plugin: PLUGIN_ID,
    ts: new Date().toISOString(),
    platform: cfg.platform ?? process.platform,
    target: {
      name: cfg.name,
      host: cfg.host,
      port: cfg.port,
      profileDir: cfg.profileDir,
      dshHome: cfg.dshHome,
      logFile: cfg.logFile,
      command: cfg.command,
    },
    /** Where each configured value came from: `config` | `env` | `platform`. */
    config: {
      sources: cfg.sources ?? {},
      commandSource: cfg.sources?.command ?? 'platform',
      pathPrefix: cfg.pathPrefix,
      graceMs: cfg.graceMs,
      shell: cfg.shell,
      pathDelimiter: cfg.pathDelimiter ?? delimiterOf(cfg.platform ?? process.platform),
    },
    listening: probe.listening,
    httpStatus: probe.httpStatus,
    managed,
    listener,
    foreign,
    /** Capabilities that fell back or are unavailable (e.g. no way to inspect pids). */
    degraded,
    uptimeSeconds: managed?.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(managed.startedAt)) / 1000)) : null,
    readyUrl: ready.url,
    readyUrlLive: ready.live,
    readyUrlSource: ready.source,
    readyUrlAt: ready.at,
    update: updateSummaryOf(cfg),
    isolation: {
      envKeys: Object.keys(env).sort(),
      pathHead: env.PATH.split(cfg.pathDelimiter ?? delimiterOf(cfg.platform ?? process.platform)).slice(0, 3),
      desktopEnvRemoved: true,
    },
  });
}

async function startWebInternal(cfg, { waitMs = cfg.readyTimeoutMs, signal } = {}) {
  const initial = await statusOf(cfg);
  if (initial.listening) {
    if (initial.managed && initial.listener && initial.listener.pid === initial.managed.pid) {
      return { action: 'start', started: false, ready: true, reason: 'already-running', status: initial };
    }
    if (cfg.allowForeignTakeover && initial.listener && looksLikeDshWeb(initial.listener.command)) {
      const stopped = await stopWeb(cfg, { reason: 'takeover before start' });
      if (!stopped.stopped) {
        return { action: 'start', started: false, ready: false, reason: 'port-busy', status: await statusOf(cfg) };
      }
    } else {
      return {
        action: 'start',
        started: false,
        ready: false,
        reason: initial.listener ? 'port-busy-foreign' : 'port-busy',
        listener: initial.listener,
        status: initial,
      };
    }
  }

  for (const dir of [path.dirname(cfg.logFile), path.dirname(cfg.pidFile)]) {
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (err) {
      return { action: 'start', started: false, ready: false, reason: 'mkdir-failed', detail: `${dir}: ${err?.message ?? err}` };
    }
  }
  // The profile must already exist: `dsh web` boots from it, and silently
  // creating an empty one only defers the failure to an opaque boot error.
  let profileStat = null;
  try {
    profileStat = await fsp.stat(cfg.profileDir);
  } catch { /* missing */ }
  if (!profileStat?.isDirectory()) {
    return { action: 'start', started: false, ready: false, reason: 'profile-missing', detail: cfg.profileDir };
  }

  await appendMarker(cfg, 'start');
  const env = buildIsolatedEnv(cfg);
  let fd;
  try {
    fd = fs.openSync(cfg.logFile, 'a');
  } catch (err) {
    return { action: 'start', started: false, ready: false, reason: 'log-open-failed', detail: err?.message ?? String(err) };
  }
  let child;
  try {
    child = spawn(cfg.command[0], cfg.command.slice(1), {
      cwd: cfg.profileDir,
      env,
      detached: true, // own session: survives Desktop quit and plugin reload
      // On Windows `detached` alone gives the child a visible console window;
      // windowsHide suppresses it (server and its console-inheriting children).
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } catch (err) {
    fs.closeSync(fd);
    return { action: 'start', started: false, ready: false, reason: 'spawn-failed', detail: err?.message ?? String(err) };
  }
  // Listeners go on before the first await: a failed exec emits 'error' on the
  // next tick, and an unhandled 'error' event would take down the Host process.
  let exited = false;
  let exitCode = null;
  let spawnError = null;
  // A failed exec (missing binary, denied spawn) reports through 'error' and
  // never emits 'exit', so without this the caller would sit out the whole
  // readiness window before reporting a timeout.
  child.once('error', (err) => {
    spawnError = err;
    exited = true;
  });
  child.once('exit', (code) => {
    exited = true;
    exitCode = code;
  });

  try {
    await writePidFile(cfg, child.pid);
  } catch (err) {
    // The server is already running; a lost pidfile only costs the "managed"
    // label, so keep going and report it instead of failing the start.
    console.error(`[dsh-web-manager] could not write pidfile ${cfg.pidFile}: ${err?.message ?? err}`);
  }
  child.unref();
  setImmediate(() => {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  });

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted?.();
    if (spawnError) {
      await removePidFile(cfg); // the pid was never a live server
      return {
        action: 'start',
        started: false,
        ready: false,
        reason: 'spawn-failed',
        detail: spawnError?.message ?? String(spawnError),
        command: cfg.command,
        status: await statusOf(cfg),
      };
    }
    if (exited) {
      const tail = await tailLog(cfg, { lines: 40 });
      return {
        action: 'start',
        started: true,
        ready: false,
        exited: true,
        reason: 'exited',
        exitCode,
        logTail: tail.lines,
        status: await statusOf(cfg),
      };
    }
    if (await portProbe(cfg, 400)) {
      // The boot line with `?token=` is printed around the moment the port
      // opens; wait for it so `start` returns a URL the caller can use now.
      await ensureReadyUrl(cfg, child.pid, { timeoutMs: 10_000 });
      const status = await statusOf(cfg);
      return { action: 'start', started: true, ready: true, readyUrl: status.readyUrl, status };
    }
    await delay(500);
  }
  return {
    action: 'start',
    started: true,
    ready: false,
    reason: 'ready-timeout',
    detail: `no listener on ${cfg.host}:${cfg.port} within ${Math.round(waitMs / 1000)}s`,
    status: await statusOf(cfg),
  };
}

/** Record why the start ended, then reflect that on the embedded status. */
async function startWeb(cfg, options) {
  const result = await startWebInternal(cfg, options);
  recordStartOutcome(cfg, result);
  if (result && result.status) result.status = applyRuntimeState(cfg, result.status);
  return result;
}

/**
 * Ask one process to go away. POSIX sends a real signal; Windows has none, so
 * `taskkill /T` is the graceful attempt (it also covers the server's own
 * children) and `taskkill /T /F` the forced one. Returns what was actually
 * done so `stop` can report it instead of pretending a signal was delivered.
 */
async function sendTermination(pid, { force }) {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
      return force ? 'sigkill' : 'sigterm';
    } catch {
      return 'nothing';
    }
  }
  const taskkill = systemBinary('taskkill.exe', [path.join(systemRoot(), 'System32', 'taskkill.exe')]);
  const args = ['/PID', String(pid), '/T'];
  if (force) args.push('/F');
  const { err } = await sh(taskkill, args, 20_000);
  if (!err) return force ? 'taskkill-force' : 'taskkill';
  if (!force) return 'nothing';
  try {
    process.kill(pid); // Node maps this to TerminateProcess on Windows
    return 'process-kill';
  } catch {
    return 'nothing';
  }
}

async function stopWeb(cfg, { force = true, graceMs = cfg.graceMs ?? 12_000, reason } = {}) {
  const status = await statusOf(cfg);
  let target = null;
  let kind = null;
  if (status.managed) {
    target = status.managed.pid;
    kind = 'managed';
  } else if (status.listener) {
    if (cfg.allowForeignTakeover && looksLikeDshWeb(status.listener.command)) {
      target = status.listener.pid;
      kind = 'foreign-dsh-web';
    } else {
      return { action: 'stop', stopped: false, reason: 'foreign-process', listener: status.listener, status };
    }
  } else {
    await removePidFile(cfg);
    clearStartOutcome(cfg); // pressing Stop dismisses a previous start failure
    return { action: 'stop', stopped: true, wasRunning: false, status: applyRuntimeState(cfg, status) };
  }

  await appendMarker(cfg, `stop (${kind}${reason ? `, ${reason}` : ''}) pid=${target}`);
  let killMethod = await sendTermination(target, { force: false });
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!(await processAlive(target))) break;
    await delay(300);
  }
  let forced = false;
  if (await processAlive(target)) {
    if (!force) {
      return { action: 'stop', stopped: false, reason: 'grace-elapsed', pid: target, killMethod, status: await statusOf(cfg) };
    }
    forced = true;
    killMethod = await sendTermination(target, { force: true });
    await delay(500);
  }
  const portDeadline = Date.now() + 5_000;
  while (Date.now() < portDeadline) {
    if (!(await portProbe(cfg, 300))) break;
    await delay(300);
  }
  await removePidFile(cfg);
  clearStartOutcome(cfg);
  return {
    action: 'stop',
    stopped: true,
    wasRunning: true,
    pid: target,
    kind,
    forced,
    killMethod,
    status: await statusOf(cfg),
  };
}

async function restartWeb(cfg, { waitMs, force, signal } = {}) {
  const stopped = await stopWeb(cfg, { force, reason: 'restart' });
  if (!stopped.stopped) {
    return { action: 'restart', restarted: false, stop: stopped };
  }
  const started = await startWeb(cfg, { waitMs, signal });
  return { action: 'restart', restarted: started.started && started.ready, ...started, stop: { pid: stopped.pid, forced: stopped.forced } };
}

// ---------------------------------------------------------------------------
// update check: current CLI version vs npm registry
// ---------------------------------------------------------------------------

const UPDATE_CACHE_TTL_MS = 5 * 60 * 1000; // per target, not per status poll
const updateCaches = new Map();

function updateCacheOf(cfg) {
  const key = outcomeKey(cfg);
  let entry = updateCaches.get(key);
  if (!entry) {
    entry = { result: null, at: 0, inflight: null };
    updateCaches.set(key, entry);
  }
  return entry;
}

const VERSION_RE = /v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/;

function parseVersion(text) {
  if (typeof text !== 'string') return null;
  const match = VERSION_RE.exec(text);
  return match ? match[1] : null;
}

function splitSemver(version) {
  const match = VERSION_RE.exec(typeof version === 'string' ? version : '');
  if (!match) return null;
  const [main, pre = ''] = match[1].split('-');
  const nums = main.split('.').map((part) => Number.parseInt(part, 10));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return { nums, pre };
}

/**
 * Numeric semver comparison with proper prerelease ordering
 * (1.0.0-rc.1 < 1.0.0). Returns negative when a < b. Never throws; an
 * unparsable side sorts as "older than everything" so bogus versions never
 * masquerade as the latest.
 */
export function compareVersions(a, b) {
  const sa = splitSemver(a);
  const sb = splitSemver(b);
  if (!sa && !sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  for (let i = 0; i < 3; i++) {
    if (sa.nums[i] !== sb.nums[i]) return sa.nums[i] - sb.nums[i];
  }
  if (!sa.pre && !sb.pre) return 0;
  if (!sa.pre) return 1; // a release outranks any of its own prereleases
  if (!sb.pre) return -1;
  const pa = sa.pre.split('.');
  const pb = sb.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]) ? Number(pa[i]) : NaN;
    const nb = /^\d+$/.test(pb[i]) ? Number(pb[i]) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb;
    } else if (Number.isFinite(na) !== Number.isFinite(nb)) {
      return Number.isFinite(na) ? -1 : 1; // numeric identifiers sort before alphanumeric
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return 0;
}

/** Walk up from `start` until a directory containing package.json is found. */
function packageDirOf(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
    if (path.basename(dir) === 'node_modules') return null;
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
}

/**
 * Version of the npm package that owns `exe`. The Homebrew layout is a
 * symlink (`/opt/homebrew/bin/dsh -> ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js`),
 * so resolve it first; a `bin` script may further `require` the real entry,
 * which is why the walk-up uses realpath'd candidates.
 */
async function versionFromExecutable(exe, npmPackage) {
  let real;
  try {
    real = await fsp.realpath(exe);
  } catch {
    return null;
  }
  const candidates = [real];
  try {
    const head = await fsp.readFile(real, 'utf8').then((text) => text.slice(0, 4096));
    for (const match of head.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      const rel = match[1];
      if (!rel.startsWith('.')) continue;
      const target = await fsp.realpath(path.join(path.dirname(real), rel)).catch(() => null);
      if (target) candidates.push(target);
    }
  } catch { /* not a text js shim — a compiled binary or unreadable */ }
  for (const candidate of candidates) {
    const dir = packageDirOf(candidate);
    if (!dir) continue;
    try {
      const pkg = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8'));
      if (pkg?.name !== npmPackage) continue; // guard against walking into a dependency
      return { version: typeof pkg.version === 'string' ? pkg.version : null, packageDir: dir, executable: real };
    } catch { /* keep walking */ }
  }
  return null;
}

/**
 * Which `dsh` binary the managed server actually uses. The managed command is
 * the primary source — its PATH is constructed item by item, so the shell's
 * `dsh` is not necessarily the web server's `dsh`. Resolution order:
 *   1. a `dsh`/`dsh.js` token inside cfg.command;
 *   2. `which dsh` against the isolated environment's PATH;
 *   3. the process command line of the listener (foreign boots).
 */
async function resolveDshExe(cfg, status) {
  const command = Array.isArray(cfg.command) ? cfg.command : [];
  const token = command.find((part) => DSH_ENTRY.test(path.basename(part)));
  if (token && token.includes('/') && fs.existsSync(token)) return token;
  const env = buildIsolatedEnv(cfg);
  const probe = await new Promise((resolve) => {
    execFile('which', ['dsh'], { env: { ...env }, timeout: 5_000, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? '' : String(stdout).trim().split('\n')[0] ?? '');
    });
  });
  if (probe && fs.existsSync(probe)) return probe;
  // The running listener's own command line is the last witness — it covers
  // foreign boots whose spawn config we never controlled. (The managed record
  // keeps an argv array, not a command string, and duplicates cfg.command.)
  const cmd = status?.listener?.command;
  if (typeof cmd === 'string' && cmd) {
    const argv = cmd.trim().split(/\s+/).map((t) => t.replace(/^["']+|["']+$/g, ''));
    const hit = argv.find((part) => part.includes('/') && DSH_ENTRY.test(path.basename(part)));
    if (hit && fs.existsSync(hit)) return hit;
  }
  return token && token.includes('/') ? token : null;
}

async function detectCurrentVersion(cfg, status) {
  const exe = await resolveDshExe(cfg, status);
  if (exe) {
    const hit = await versionFromExecutable(exe, cfg.npmPackage);
    if (hit?.version) {
      return { version: hit.version, executable: exe, packageDir: hit.packageDir, method: 'package-json' };
    }
    const probe = await sh(exe, ['--version'], 5_000);
    const version = parseVersion(probe.stdout) ?? parseVersion(probe.stderr);
    if (version) return { version, executable: exe, packageDir: hit?.packageDir ?? null, method: 'cli --version' };
    return { version: null, executable: exe, packageDir: hit?.packageDir ?? null, method: null };
  }
  return { version: null, executable: null, packageDir: null, method: null };
}

/** One GET against the npm registry; resolves the latest dist-tag or throws. */
function fetchLatestVersion(cfg) {
  return new Promise((resolve, reject) => {
    const encoded = cfg.npmPackage.startsWith('@')
      ? cfg.npmPackage.replace('/', '%2f')
      : cfg.npmPackage;
    const request = https.get(`${cfg.npmRegistry}/${encoded}`, { timeout: cfg.registryTimeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4_000_000) request.destroy(new Error('registry response too large'));
      });
      res.on('end', () => {
        if (res.statusCode === 404) return reject(new Error(`package ${cfg.npmPackage} not found on registry`));
        if (res.statusCode !== 200) return reject(new Error(`registry HTTP ${res.statusCode}`));
        try {
          const data = JSON.parse(body);
          const version = data?.['dist-tags']?.latest;
          if (typeof version !== 'string' || !version) return reject(new Error('registry answer has no dist-tags.latest'));
          resolve(version);
        } catch (err) {
          reject(new Error(`unparseable registry response: ${err?.message ?? err}`));
        }
      });
      res.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error(`registry timeout after ${cfg.registryTimeoutMs}ms`)));
    request.on('error', reject);
  });
}

async function checkUpdateNow(cfg) {
  const checkedAt = new Date().toISOString();
  const status = await statusOf(cfg);
  const current = await detectCurrentVersion(cfg, status);
  const base = {
    action: 'check-update',
    ok: true,
    checkedAt,
    package: cfg.npmPackage,
    registry: cfg.npmRegistry,
    currentVersion: current.version,
    executable: current.executable,
    packageDir: current.packageDir,
  };
  if (!current.version) {
    return {
      ...base,
      state: 'unknown-current',
      latestVersion: null,
      updateAvailable: null,
      error: current.executable
        ? `could not read a version from ${current.executable}`
        : 'no dsh executable found in the managed command or PATH',
    };
  }
  let latest;
  try {
    latest = await fetchLatestVersion(cfg);
  } catch (err) {
    return {
      ...base,
      state: 'check-failed',
      latestVersion: null,
      updateAvailable: null,
      error: err?.message ?? String(err),
    };
  }
  const cmp = compareVersions(current.version, latest);
  return {
    ...base,
    state: cmp < 0 ? 'update-available' : 'up-to-date',
    latestVersion: latest,
    updateAvailable: cmp < 0,
    error: null,
  };
}

/**
 * TTL-cached facade. `force` bypasses the cache; concurrent callers share one
 * in-flight probe so a panel refresh storm never hammers the registry.
 * A failed check is still cached — repeated clicking should not turn into a
 * retry loop against an unreachable network, only `force` retries early.
 */
export async function checkUpdate(cfg, { force = false } = {}) {
  const cache = updateCacheOf(cfg);
  const fresh = cache.result && Date.now() - cache.at < UPDATE_CACHE_TTL_MS;
  if (!force && fresh) {
    return { ...cache.result, cached: true, cacheAgeSeconds: Math.round((Date.now() - cache.at) / 1000) };
  }
  if (!force && cache.inflight) return cache.inflight;
  const probe = (async () => {
    const result = await checkUpdateNow(cfg);
    cache.result = result;
    cache.at = Date.now();
    cache.inflight = null;
    return { ...result, cached: false };
  })();
  if (!force) {
    cache.inflight = probe.catch(() => null);
    return probe;
  }
  return probe;
}

/** Cached result only (or null before the first check) — used to annotate status. */
function updateSummaryOf(cfg) {
  const cache = updateCacheOf(cfg);
  if (!cache.result) return null;
  return {
    state: cache.result.state,
    currentVersion: cache.result.currentVersion,
    latestVersion: cache.result.latestVersion,
    updateAvailable: cache.result.updateAvailable,
    checkedAt: cache.result.checkedAt,
    cached: true,
    cacheAgeSeconds: Math.round((Date.now() - cache.at) / 1000),
  };
}
// ---------------------------------------------------------------------------
// agent tool
// ---------------------------------------------------------------------------

function createTool(cfg) {
  return {
    name: 'dsh_web',
    description:
      'Manage the standalone CLI `dsh web` server that serves the user\u2019s own web GUI ' +
      '(default http://127.0.0.1:3080, profile ~/.dsh/profiles/web) independently of this Desktop app. ' +
      'Actions: status reports the listener, the manager-spawned process, an HTTP probe and the current ' +
      'access URL with its ?token= (verified against the live server, remembered across Desktop restarts, ' +
      'and returned even after a stop as the last known address with readyUrlLive=false); start spawns the ' +
      'server detached with an isolated environment; ' +
      'stop terminates the managed process, or a foreign listener only when its command line matches `dsh web`; ' +
      'restart performs stop then start; logs tails the server log; ' +
      'check-update compares the version of the dsh binary the managed server actually uses against the npm ' +
      'registry and reports up-to-date / update-available / check-failed (TTL-cached for 5 minutes, ' +
      'pass force=true to bypass). ' +
      'After start or restart, read the returned access URL \u2014 the ?token= changes between boots.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop', 'restart', 'logs', 'check-update'], description: 'Operation to perform.' },
        lines: { type: 'number', description: 'logs only: trailing lines to return; 200 default, 2000 max.' },
        grep: { type: 'string', description: 'logs only: case-insensitive substring filter.' },
        waitSeconds: { type: 'number', description: 'start and restart only: how long to wait for the port to answer; 90 default, 300 max.' },
        force: { type: 'boolean', description: 'stop and restart only: escalate to a hard kill (SIGKILL / taskkill /F) when the graceful window elapses — 12s on macOS and Linux, 3s on Windows; default true. check-update only: bypass the 5-minute result cache; default false.' },
      },
      required: ['action'],
      additionalProperties: true,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const action = args?.action;
      if (!['status', 'start', 'stop', 'restart', 'logs', 'check-update'].includes(action)) {
        throw new Error(`dsh_web: unknown action ${JSON.stringify(action)}`);
      }
      const waitMs = clampInt(args?.waitSeconds, 5, 300, 90) * 1000;
      const signal = exec?.signal;
      switch (action) {
        case 'status':
          return JSON.stringify(await statusOf(cfg));
        case 'logs':
          return JSON.stringify(await tailLog(cfg, { lines: clampInt(args?.lines, 1, 2000, 200), grep: args?.grep }));
        case 'start':
          return JSON.stringify(await startWeb(cfg, { waitMs, signal }));
        case 'stop':
          return JSON.stringify(await stopWeb(cfg, { force: args?.force !== false }));
        case 'restart':
          return JSON.stringify(await restartWeb(cfg, { waitMs, force: args?.force !== false, signal }));
        case 'check-update':
          return JSON.stringify(await checkUpdate(cfg, { force: args?.force === true }));
        default:
          throw new Error(`dsh_web: unhandled action ${JSON.stringify(action)}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// web routes for the Client panel
// ---------------------------------------------------------------------------

function isLoopbackAddr(addr) {
  if (!addr) return false;
  const a = String(addr).toLowerCase();
  return a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

function hostNameOf(hostHeader) {
  if (!hostHeader) return '';
  const trimmed = hostHeader.trim();
  const bracket = trimmed.lastIndexOf(']');
  if (trimmed.startsWith('[') && bracket !== -1) return trimmed.slice(1, bracket);
  const colon = trimmed.lastIndexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

/**
 * Loopback-only, loopback-Host (anti DNS-rebinding), mutating POSTs only from
 * the Desktop shell or a same-origin page.
 *
 * The Desktop renders this UI at `dsh-desktop://harness/` and proxies requests
 * through HarnessShell.handle, which forwards the browser request after
 * deleting `origin`, `sec-fetch-site` and `host` (rewriting origin only when
 * the renderer supplied one). A panel POST therefore arrives with no
 * Origin/Referer at all, while browsers always attach Origin to a cross-site
 * POST — so an absent source is a trusted local caller, any http(s) source
 * must be same-origin, and `dsh-desktop:` origins are the shell itself.
 */
function fenceOk(ctx, req, res) {
  const remote = req.socket?.remoteAddress ?? '';
  if (!isLoopbackAddr(remote)) {
    sendJson(res, 403, { error: 'non-loopback connection' });
    return false;
  }
  const hostHeader = req.headers.host ?? '';
  if (!isLoopbackAddr(hostNameOf(hostHeader))) {
    sendJson(res, 403, { error: 'untrusted host header' });
    return false;
  }
  if (req.method === 'POST') {
    const origin = req.headers.origin ?? null;
    const referer = req.headers.referer ?? null;
    const source = origin ?? referer ?? '';
    let allowed = source === '';
    if (!allowed) {
      try {
        const url = new URL(source);
        allowed = url.protocol === 'dsh-desktop:' || url.host === hostHeader;
      } catch {
        allowed = false;
      }
    }
    if (!allowed) {
      console.error(
        `[dsh-web-manager] refused ${req.method} ${req.url}: origin=${JSON.stringify(origin)} referer=${JSON.stringify(referer)} host=${JSON.stringify(hostHeader)} sec-fetch-site=${JSON.stringify(req.headers['sec-fetch-site'] ?? null)}`,
      );
      sendJson(res, 403, { error: 'cross-origin request refused' });
      return false;
    }
  }
  const connection = ctx.get('connection');
  if (connection && typeof connection.requestRejection === 'function') {
    try {
      const rejection = connection.requestRejection(req);
      if (rejection) {
        sendJson(res, 403, { error: 'request rejected by host policy' });
        return false;
      }
    } catch { /* the explicit fence above already held */ }
  }
  return true;
}

function mountRoutes(ctx, cfg) {
  return ctx.inject(['webServer'], (injected) => {
    // Inside this callback the injected services are exposed as properties on a
    // restricted context proxy: touching any other property — even to type-check
    // the argument — throws `cannot get property "…" without inject`. Resolve
    // the service through the injected name or `get`, never by probing.
    let webServer;
    try {
      webServer = injected?.webServer ?? injected?.get?.('webServer') ?? ctx.get('webServer');
    } catch {
      webServer = ctx.get('webServer');
    }
    if (!webServer || typeof webServer.register !== 'function') return;
    const wrapped = (handler) => async (req, res) => {
      if (!fenceOk(ctx, req, res)) return;
      try {
        await handler(req, res);
      } catch (err) {
        sendJson(res, 500, { error: err?.message ?? String(err) });
      }
    };

    const readBody = (req) => new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 8_192) {
          raw = '';
          req.destroy();
          resolve({});
        }
      });
      req.on('end', () => {
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch { resolve({}); }
      });
      req.on('error', () => resolve({}));
      req.on('close', () => resolve({}));
    });

    const queryOf = (req) => new URL(req.url ?? '/', 'http://localhost').searchParams;

    const routes = [
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/health`,
        handler: wrapped(async (_req, res) => sendJson(res, 200, { ok: true, plugin: PLUGIN_ID })),
      },
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/status`,
        handler: wrapped(async (_req, res) => sendJson(res, 200, await statusOf(cfg))),
      },
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/logs`,
        handler: wrapped(async (req, res) => {
          const query = queryOf(req);
          const data = await tailLog(cfg, {
            lines: clampInt(query.get('lines'), 1, 2000, 200),
            grep: query.get('grep') ?? undefined,
          });
          sendJson(res, 200, data);
        }),
      },
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/start`,
        handler: wrapped(async (req, res) => {
          const body = await readBody(req);
          const result = await startWeb(cfg, { waitMs: clampInt(body?.waitSeconds, 5, 300, 90) * 1000 });
          sendJson(res, 200, result);
        }),
      },
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/stop`,
        handler: wrapped(async (req, res) => {
          const body = await readBody(req);
          const result = await stopWeb(cfg, { force: body?.force !== false });
          sendJson(res, 200, result);
        }),
      },
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/restart`,
        handler: wrapped(async (req, res) => {
          const body = await readBody(req);
          const result = await restartWeb(cfg, {
            waitMs: clampInt(body?.waitSeconds, 5, 300, 90) * 1000,
            force: body?.force !== false,
          });
          sendJson(res, 200, result);
        }),
      },
      {
        kind: 'exact',
        path: `${ROUTE_ROOT}/api/check-update`,
        handler: wrapped(async (req, res) => {
          // GET answers the cached probe (or the first one); POST with
          // {"force": true} bypasses the 5-minute TTL — the panel's manual
          // button. A registry failure is a 200 with state=check-failed,
          // because the endpoint itself worked.
          const body = req.method === 'POST' && typeof req.on === 'function' ? await readBody(req) : {};
          const result = await checkUpdate(cfg, { force: body?.force === true });
          sendJson(res, 200, result);
        }),
      },
    ];

    const disposers = routes.map((route) => webServer.register(route));
    return () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* already gone */ }
      }
    };
  });
}

// ---------------------------------------------------------------------------
// plugin entry
// ---------------------------------------------------------------------------

export const inject = ['tools'];

/**
 * The process-identity predicate, exported so `scripts/verify.mjs` can pin the
 * accept/reject matrix offline — it is the only thing standing between a
 * restart and an unrelated process.
 */
export { looksLikeDshWeb };

export function apply(ctx, config) {
  const cfg = defaultConfig(config);
  const disposers = [];
  disposers.push(ctx.effect(() => mountRoutes(ctx, cfg), `${PLUGIN_ID}: panel routes`));
  disposers.push(ctx.tools.register(createTool(cfg)));
  return () => {
    for (const dispose of disposers) {
      try { dispose(); } catch { /* already disposed */ }
    }
  };
}
