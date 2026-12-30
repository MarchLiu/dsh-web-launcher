#!/usr/bin/env node
/**
 * Offline check for both halves of the plugin — no Desktop restart required.
 *
 * Covers:
 *   1. registration: the `dsh_web` tool and the six panel routes;
 *   2. the request fence (Desktop proxy, same-origin, hostile origins/hosts);
 *   3. the process-identity matcher that authorises a takeover, including the
 *      macOS, Linux and Windows boot lines;
 *   3b. access-URL parsing;
 *   3c. platform defaults, the config > env > platform layering, the isolated
 *      environment, and the pid/port output parsers;
 *   4. start failures that must surface fast (missing profile, missing binary);
 *   5. i18n parity: every panel key exists in both languages, and the dictionary
 *      is used through the locale service in one atomic call;
 *   6. read-only status/logs against the live `dsh web` port.
 *
 * Usage: node scripts/verify.mjs
 * Exit code 0 = all checks passed.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  apply,
  buildIsolatedEnv,
  commandFromPs,
  compareVersions,
  defaultConfig,
  delimiterOf,
  listenerPidFromLinuxNetstat,
  listenerPidFromLsof,
  listenerPidFromNetstat,
  listenerPidFromSs,
  looksLikeDshWeb,
  parseAccessUrls,
} from '../index.js';

const results = [];
const check = (name, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, actual, expected, pass });
  return pass;
};
const note = (text) => results.push({ note: text });

// ---------------------------------------------------------------------------
// a fake cordis context, enough for both plugin instances
// ---------------------------------------------------------------------------

function instanceWith(config) {
  const tools = [];
  const routes = [];
  const webServer = { register: (route) => { routes.push(route); return () => {}; } };
  const ctx = {
    effect: (fn) => fn(),
    on: () => () => {},
    get: (name) => (name === 'webServer' ? webServer : undefined),
    inject: (_deps, cb) => cb({ get: (name) => (name === 'webServer' ? webServer : undefined), webServer }),
    tools: { register: (definition) => { tools.push(definition); return () => {}; } },
  };
  apply(ctx, config);
  return { tools, routes, tool: tools.find((t) => t.name === 'dsh_web') };
}

const makeCtx = () => instanceWith({});

// ---------------------------------------------------------------------------
// 1. registration
// ---------------------------------------------------------------------------

const live = makeCtx();
check('tool registered', live.tool !== undefined, true);
check('tool actions', [...(live.tool?.parameters?.properties?.action?.enum ?? [])], ['status', 'start', 'stop', 'restart', 'logs', 'check-update']);
check('route count', live.routes.length, 7);
check('route paths', live.routes.map((r) => r.path).sort(), [
  '/dsh-web-manager/api/check-update',
  '/dsh-web-manager/api/health',
  '/dsh-web-manager/api/logs',
  '/dsh-web-manager/api/restart',
  '/dsh-web-manager/api/start',
  '/dsh-web-manager/api/status',
  '/dsh-web-manager/api/stop',
]);

// ---------------------------------------------------------------------------
// 2. the request fence
// ---------------------------------------------------------------------------

function fakeRes() {
  return {
    statusCode: null, body: '', writableEnded: false,
    writeHead(code) { this.statusCode = code; },
    end(body) { this.body = body; this.writableEnded = true; },
  };
}

async function call(routes, routePath, { method = 'GET', headers = {}, socket = { remoteAddress: '127.0.0.1' } } = {}) {
  const route = routes.find((r) => r.path === routePath);
  if (!route) throw new Error(`no route for ${routePath}`);
  const req = { method, url: routePath, headers: { host: '127.0.0.1:43129', ...headers }, socket };
  const res = fakeRes();
  await route.handler(req, res);
  return { status: res.statusCode, body: res.body, json: () => JSON.parse(res.body) };
}

const health = '/dsh-web-manager/api/health';
check('GET health', (await call(live.routes, health)).status, 200);
check('POST no origin (Desktop proxy)', (await call(live.routes, health, { method: 'POST' })).status, 200);
check('POST shell origin', (await call(live.routes, health, { method: 'POST', headers: { origin: 'dsh-desktop://harness' } })).status, 200);
check('POST same origin', (await call(live.routes, health, { method: 'POST', headers: { origin: 'http://127.0.0.1:43129' } })).status, 200);
check('POST evil origin', (await call(live.routes, health, { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
check('POST null origin', (await call(live.routes, health, { method: 'POST', headers: { origin: 'null' } })).status, 403);
check('POST non-loopback', (await call(live.routes, health, { method: 'POST', socket: { remoteAddress: '10.0.0.9' } })).status, 403);
check('POST evil host', (await call(live.routes, health, { method: 'POST', headers: { host: 'evil.example' } })).status, 403);

// ---------------------------------------------------------------------------
// 3. process identity: accept the real boot lines, reject the neighbours
// ---------------------------------------------------------------------------

const accept = [
  ['dsh web', 'bare dsh'],
  ['/opt/homebrew/bin/node /opt/homebrew/bin/dsh web --no-open', 'homebrew boot'],
  ['node /usr/local/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js web --no-open', 'js entry'],
  ['node /x/dsh.js --verbose web', 'flag before subcommand'],
  ['"/opt/homebrew/bin/node" "/x/dsh" "web"', 'quoted argv'],
  ['node /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js web', 'posix package entry'],
  ['"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\m\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web --no-open', 'windows install line'],
  ['D:\\node\\node.exe D:/node_modules/@deepseek-ai/dsh/lib/bin.js web', 'windows line with forward slashes'],
  ['dsh.cmd web', 'windows cmd shim'],
  ['dsh.ps1 web --no-open', 'windows powershell shim'],
];
for (const [cmd, label] of accept) check(`matcher accepts ${label}`, looksLikeDshWeb(cmd), true);

const reject = [
  ['', 'empty'],
  ['node /x/dsh-desktop.js --profile web', 'dsh-desktop'],
  ['node /x/dsh-web-manager.js start web', 'dsh-web-manager'],
  ['node /x/dsh.js serve --name web', 'web as a flag value'],
  ['/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop', 'the Desktop app itself'],
  ['node C:\\Users\\m\\jobs\\dsh-web-launcher\\index.js web', 'this plugin itself'],
  ['node C:\\tools\\bin.js web', 'a bin.js outside @deepseek-ai/dsh'],
  ['node C:\\x\\node_modules\\@deepseek-ai\\dsh-web-launcher\\lib\\bin.js web', 'another dsh-* package entry'],
];
for (const [cmd, label] of reject) check(`matcher rejects ${label}`, looksLikeDshWeb(cmd), false);

// ---------------------------------------------------------------------------
// 3b. access URL parsing: only this target's tokens, newest first
// ---------------------------------------------------------------------------

const urlCfg = { host: '127.0.0.1', port: 3080 };
const urlText = [
  'starting',
  'dsh web: http://127.0.0.1:3080/?token=old-token',
  'noise between boots',
  'dsh web: http://127.0.0.1:3080/?token=new-token',
  'dsh web: http://127.0.0.1:3099/?token=other-port',
  'dsh web: http://10.0.0.5:3080/?token=remote-host',
  'dsh web: https://localhost:3080/?token=localhost-token',
].join('\n');
check('parseAccessUrls filters port/host and prefers the newest', parseAccessUrls(urlText, urlCfg), [
  'https://localhost:3080/?token=localhost-token',
  'http://127.0.0.1:3080/?token=new-token',
  'http://127.0.0.1:3080/?token=old-token',
]);
check('parseAccessUrls strips log punctuation',
  parseAccessUrls('see http://127.0.0.1:3080/?token=abc123).', urlCfg),
  ['http://127.0.0.1:3080/?token=abc123']);
check('parseAccessUrls ignores text without tokens', parseAccessUrls('no url here', urlCfg), []);
const probeCfg = defaultConfig({ port: 3999 });
check('entry file defaults under the dsh run dir',
  probeCfg.entryFile,
  path.join(probeCfg.dshHome, 'run', 'dsh-web-manager-3999.entry.json'));
check('entry file can be overridden',
  defaultConfig({ port: 3999, entryFile: '~/custom.entry.json' }).entryFile,
  path.join(os.homedir(), 'custom.entry.json'));

// ---------------------------------------------------------------------------
// 3c. platform defaults, layered overrides, isolated env, output parsers
// ---------------------------------------------------------------------------

const onlyExisting = (...paths) => (candidate) => paths.includes(candidate);

const darwinCfg = defaultConfig({}, {
  platform: 'darwin',
  env: {},
  exists: onlyExisting('/opt/homebrew/bin/node', '/opt/homebrew/bin/dsh'),
});
check('darwin boot command is the homebrew line', darwinCfg.command,
  ['/opt/homebrew/bin/node', '/opt/homebrew/bin/dsh', 'web', '--no-open']);
check('darwin PATH prefix is the node bin dir', darwinCfg.pathPrefix, '/opt/homebrew/bin');
check('darwin shell is zsh', darwinCfg.shell, '/bin/zsh');
check('darwin graceful window is 12s', darwinCfg.graceMs, 12_000);
check('darwin PATH delimiter', darwinCfg.pathDelimiter, ':');
check('darwin command is labelled platform', darwinCfg.sources.command, 'platform');

const linuxCfg = defaultConfig({}, { platform: 'linux', env: {}, exists: () => false });
check('linux falls back to the PATH dsh', linuxCfg.command, ['dsh', 'web', '--no-open']);
check('linux PATH prefix', linuxCfg.pathPrefix, '/usr/local/bin');
check('linux shell is bash', linuxCfg.shell, '/bin/bash');
check('unknown platforms keep the POSIX shape',
  defaultConfig({}, { platform: 'freebsd', env: {}, exists: () => false }).shell, '/bin/bash');

const winEnv = {
  ProgramFiles: 'C:\\Program Files',
  APPDATA: 'C:\\Users\\verify\\AppData\\Roaming',
  USERPROFILE: 'C:\\Users\\verify',
  SystemRoot: 'C:\\Windows',
  ComSpec: 'C:\\Windows\\system32\\cmd.exe',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  TEMP: 'C:\\Users\\verify\\AppData\\Local\\Temp',
  PATH: 'C:\\ProgramData\\dsh-desktop\\bin;C:\\Windows\\system32',
  DSH_PROFILE: 'leak',
  DSH_SESSION_ID: 'leak',
  DSH_WEB_URL: 'leak',
  NODE_COMPILE_CACHE: 'leak',
};
const winNode = path.join(winEnv.ProgramFiles, 'nodejs', 'node.exe');
const winEntry = path.join(winEnv.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const winCfg = defaultConfig({}, {
  platform: 'win32',
  env: winEnv,
  exists: onlyExisting(winNode, winEntry),
  electron: true,
  execPath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
});
check('win32 boot command runs the package entry', winCfg.command, [winNode, winEntry, 'web', '--no-open']);
check('win32 boot command never spawns the Electron binary', winCfg.command[0], winNode);
check('win32 PATH prefix is the node directory', winCfg.pathPrefix, path.dirname(winNode));
check('win32 has no POSIX shell', winCfg.shell, null);
check('win32 graceful window is short', winCfg.graceMs, 3_000);
check('win32 PATH delimiter', winCfg.pathDelimiter, ';');

const winIsolated = buildIsolatedEnv(winCfg, { platform: 'win32', env: winEnv });
check('windows env carries the essentials',
  ['SystemRoot', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'TEMP', 'APPDATA'].every((key) => typeof winIsolated[key] === 'string'), true);
check('windows PATH keeps its delimiter and drops the Desktop bin dir',
  winIsolated.PATH.includes(';') && !/dsh[- ]?desktop/i.test(winIsolated.PATH), true);
check('windows env has no POSIX SHELL', 'SHELL' in winIsolated, false);
check('isolated env never inherits harness variables',
  ['DSH_PROFILE', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'NODE_COMPILE_CACHE'].some((key) => key in winIsolated), false);

const posixIsolated = buildIsolatedEnv(darwinCfg, {
  platform: 'darwin',
  env: { PATH: '/usr/bin:/bin', DSH_SESSION_ID: 'leak', LANG: 'zh_CN.UTF-8' },
});
check('posix env keeps SHELL/TERM/LANG',
  [posixIsolated.SHELL, posixIsolated.TERM, posixIsolated.LANG],
  ['/bin/zsh', 'xterm-256color', 'zh_CN.UTF-8']);
check('posix PATH uses the : delimiter', posixIsolated.PATH, '/opt/homebrew/bin:/usr/bin:/bin');
check('posix env drops harness variables', 'DSH_SESSION_ID' in posixIsolated, false);

// The installation overrides the platform default; the env layer sits between.
const layered = defaultConfig(
  { pathPrefix: '', command: ['C:/node.exe', '/x/bin.js', 'web'], port: 3199, extraEnv: { EXTRA_A: '1' } },
  {
    platform: 'win32',
    env: {
      ...winEnv,
      DSH_WEB_MANAGER_PORT: '4555',
      DSH_WEB_MANAGER_PATH_PREFIX: '/from-env',
      DSH_WEB_MANAGER_COMMAND: '["/e/node","/e/dsh","web"]',
      DSH_WEB_MANAGER_EXTRA_ENV: '{"EXTRA_A":"env","EXTRA_B":"2"}',
    },
    exists: onlyExisting(winNode, winEntry),
  },
);
check('config beats the env layer (port)', layered.port, 3199);
check('config beats the env layer (command)', layered.command, ['C:/node.exe', '/x/bin.js', 'web']);
check('an empty string is a real override, not a fallback', layered.pathPrefix, '');
check('sources name the winning layer',
  [layered.sources.port, layered.sources.command, layered.sources.pathPrefix],
  ['config', 'config', 'config']);
check('extraEnv merges config over env', layered.extraEnv, { EXTRA_A: '1', EXTRA_B: '2' });

const envOnly = defaultConfig({}, {
  platform: 'linux',
  env: {
    DSH_WEB_MANAGER_PORT: '4555',
    DSH_WEB_MANAGER_COMMAND: '["/e/node","/e/dsh","web"]',
    DSH_WEB_MANAGER_GRACE_MS: '2000',
    DSH_WEB_MANAGER_ALLOW_FOREIGN_TAKEOVER: 'false',
  },
  exists: () => false,
});
check('env layer supplies the command', envOnly.command, ['/e/node', '/e/dsh', 'web']);
check('env layer supplies the port', envOnly.port, 4555);
check('env layer supplies the graceful window', envOnly.graceMs, 2_000);
check('env layer can disable takeover', envOnly.allowForeignTakeover, false);
check('env layer is labelled as env', [envOnly.sources.command, envOnly.sources.port], ['env', 'env']);
check('a malformed DSH_WEB_MANAGER_COMMAND is ignored', defaultConfig({}, {
  platform: 'linux',
  env: { DSH_WEB_MANAGER_COMMAND: '{not json' },
  exists: () => false,
}).command, ['dsh', 'web', '--no-open']);

// Parsers behind the inspection tools: pure functions over each OS's output.
check('lsof pid', listenerPidFromLsof('42704\n'), 42_704);
const NETSTAT_WIN = [
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       944',
  '  TCP    127.0.0.1:3080         0.0.0.0:0              LISTENING       42704',
  '  TCP    [::1]:3080             [::]:0                 LISTENING       42705',
  '  TCP    127.0.0.1:3080         127.0.0.1:52100        ESTABLISHED     42704',
  '  TCP    127.0.0.1:3081         0.0.0.0:0              LISTENING       999',
].join('\r\n');
check('netstat finds the listening pid of the target port', listenerPidFromNetstat(NETSTAT_WIN, 3080), 42_704);
check('netstat ignores other ports', listenerPidFromNetstat(NETSTAT_WIN, 3081), 999);
check('netstat reports nothing for an unlistened port', listenerPidFromNetstat(NETSTAT_WIN, 3999), null);
check('netstat reads IPv6 listeners', listenerPidFromNetstat('  TCP    [::1]:3080   [::]:0   LISTENING   42705', 3080), 42_705);
check('ss pid',
  listenerPidFromSs('LISTEN 0 4096 127.0.0.1:3080 0.0.0.0:* users:(("node",pid=42704,fd=20))', 3080), 42_704);
check('ss ignores other ports',
  listenerPidFromSs('LISTEN 0 4096 127.0.0.1:3081 0.0.0.0:* users:(("node",pid=1,fd=20))', 3080), null);
check('linux netstat pid',
  listenerPidFromLinuxNetstat('tcp 0 0 127.0.0.1:3080 0.0.0.0:* LISTEN 42704/node', 3080), 42_704);
check('ps command line', commandFromPs('  node /x/dsh web\n'), 'node /x/dsh web');
check('empty ps output is an empty command', commandFromPs('\n\n'), '');

// ---------------------------------------------------------------------------
// 4. start failures must be reported quickly, not as a readiness timeout
// ---------------------------------------------------------------------------

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-web-manager-verify-'));
try {
  // A fresh instance with its own config, on a port nothing listens on.
  const badCtx = instanceWith({
    port: 45999,
    profileDir: tmp,
    logFile: path.join(tmp, 'logs', 'missing-binary.log'),
    pidFile: path.join(tmp, 'run', 'missing-binary.pid'),
    command: ['/nonexistent/dsh-binary-for-verify', 'web'],
  });
  const startedAt = Date.now();
  const failed = JSON.parse(await badCtx.tool.execute({ action: 'start', waitSeconds: 5 }, {}));
  const elapsed = Date.now() - startedAt;
  check('missing binary reports spawn-failed', failed.reason, 'spawn-failed');
  check('missing binary fails fast (<4s, not the 5s window)', elapsed < 4000, true);
  check('missing binary leaves no pid record', fs.existsSync(path.join(tmp, 'run', 'missing-binary.pid')), false);
  note(`missing binary reported after ${elapsed}ms: ${String(failed.detail ?? '').slice(0, 80)}`);

  const failedStatus = JSON.parse(await badCtx.tool.execute({ action: 'status' }, {}));
  check('failed start is exposed as a tri-state', failedStatus.state, 'failed');
  check('failed start carries its reason', failedStatus.failure?.reason, 'spawn-failed');
  const dismissed = JSON.parse(await badCtx.tool.execute({ action: 'stop' }, {}));
  check('stop dismisses the failed state', dismissed.status?.state, 'stopped');
  check('stop clears the failure record', dismissed.status?.failure, null);

  const goneProfile = instanceWith({
    port: 45998,
    profileDir: path.join(tmp, 'no-such-profile'),
    logFile: path.join(tmp, 'logs', 'no-profile.log'),
    pidFile: path.join(tmp, 'run', 'no-profile.pid'),
  });
  const noProfile = JSON.parse(await goneProfile.tool.execute({ action: 'start', waitSeconds: 5 }, {}));
  check('missing profile reports profile-missing', noProfile.reason, 'profile-missing');
  check('missing profile is not created', fs.existsSync(path.join(tmp, 'no-such-profile')), false);
} finally {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 4b. the entry URL is recovered, verified and remembered
// ---------------------------------------------------------------------------

const entryTmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-web-entry-verify-'));
// Count every successful token exchange: it is the side effect that wrote a
// new browser-login row per poll in the real server.
const fake = { token: 'token-one', exchanges: 0 };
const fakeServer = http.createServer((req, res) => {
  const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (parsed.pathname === '/' && parsed.searchParams.get('token') === fake.token) {
    fake.exchanges += 1;
    res.writeHead(303, { location: './' });
  } else {
    res.writeHead(401);
  }
  res.end();
});
await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
const fakePort = fakeServer.address().port;
const stopFakeServer = () => new Promise((resolve) => {
  fakeServer.close(() => resolve());
  fakeServer.closeAllConnections?.();
});
try {
  const logFile = path.join(entryTmp, 'web.log');
  const entryFile = path.join(entryTmp, 'entry.json');
  const ctx = instanceWith({
    port: fakePort,
    profileDir: entryTmp,
    logFile,
    pidFile: path.join(entryTmp, 'web.pid'),
    entryFile,
  });
  const url1 = `http://127.0.0.1:${fakePort}/?token=${fake.token}`;
  // The boot line sits far beyond any 300-line tail, the shape of the real log.
  const bootLog = [`dsh web: ${url1}`];
  for (let i = 0; i < 1500; i++) bootLog.push(`noise ${i}`);
  await fsp.writeFile(logFile, `${bootLog.join('\n')}\n`);

  let st = (await call(ctx.routes, '/dsh-web-manager/api/status')).json();
  check('status recovers a URL beyond the old 300-line tail', st.readyUrl, url1);
  check('recovered URL is verified against the live server', st.readyUrlLive, true);
  check('verified URL is persisted to the entry file', JSON.parse(await fsp.readFile(entryFile, 'utf8')).url, url1);
  check('the first verification is one token exchange', fake.exchanges, 1);

  await fsp.writeFile(logFile, 'log rotated, token line gone\n');
  st = (await call(ctx.routes, '/dsh-web-manager/api/status')).json();
  check('entry file keeps the URL when the log rotates', st.readyUrl, url1);
  check('remembered URL is still verified', st.readyUrlLive, true);
  check('a later poll does not exchange the remembered token again', fake.exchanges, 1);

  fake.token = 'token-two';
  const url2 = `http://127.0.0.1:${fakePort}/?token=${fake.token}`;
  await fsp.writeFile(logFile, `dsh web: ${url2}\n`);
  st = (await call(ctx.routes, '/dsh-web-manager/api/status')).json();
  check('a restarted server replaces the remembered URL', st.readyUrl, url2);
  check('the replacement URL is verified live', st.readyUrlLive, true);
  check('entry file follows the new token', JSON.parse(await fsp.readFile(entryFile, 'utf8')).url, url2);
  check('a replaced token is exchanged exactly once', fake.exchanges, 2);

  st = (await call(ctx.routes, '/dsh-web-manager/api/status')).json();
  check('polling keeps the replaced URL verified', st.readyUrl, url2);
  check('polling does not exchange the replaced token again', fake.exchanges, 2);

  await stopFakeServer();
  st = (await call(ctx.routes, '/dsh-web-manager/api/status')).json();
  check('stopped status keeps the last known URL', st.readyUrl, url2);
  check('stopped status marks the remembered URL as not live', st.readyUrlLive, false);
} finally {
  if (fakeServer.listening) await stopFakeServer();
  await fsp.rm(entryTmp, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 4c. update check: semver ordering and graceful registry failure
// ---------------------------------------------------------------------------

for (const [a, b, sign, label] of [
  ['1.0.0', '1.0.1', -1, 'patch bump'],
  ['1.0.0', '1.0.0', 0, 'equal'],
  ['1.1.0', '1.0.9', 1, 'minor outranks patch'],
  ['0.3.0-rc.1', '0.3.0-rc.2', -1, 'prerelease numbers'],
  ['0.3.0-rc.2', '0.3.0', -1, 'release outranks its prereleases'],
  ['1.0.0-alpha', '1.0.0-alpha.1', -1, 'shorter prerelease sorts first'],
  ['1.0.0-alpha.1', '1.0.0-alpha.beta', -1, 'numeric before alphanumeric'],
]) {
  const cmp = Math.sign(compareVersions(a, b));
  check(`compareVersions ${label} (${a} vs ${b})`, cmp, sign);
}

// A registry URL that can never answer: the probe must degrade to a
// check-failed result (200, never a 500) and not take out the route.
{
  const noNet = instanceWith({
    port: 45997,
    profileDir: os.tmpdir(),
    npmRegistry: 'http://127.0.0.1:9',
    registryTimeoutMs: 800,
  });
  const res = await call(noNet.routes, '/dsh-web-manager/api/check-update', { method: 'POST' });
  check('check-update never 500s on registry failure', res.status, 200);
  const probe = res.json();
  check('check-update failure degrades to a state', probe.state === 'check-failed' || probe.state === 'unknown-current', true);
  check('check-update carries the package name', probe.package, '@deepseek-ai/dsh');
  check('check-update carries an error message', typeof probe.error === 'string' && probe.error.length > 0, true);
  const again = await call(noNet.routes, '/dsh-web-manager/api/check-update');
  check('check-update result is TTL-cached', again.json().cached, true);
  // The fake-req harness cannot carry a JSON body, so exercise the force
  // semantics directly: force=true must answer uncached even inside the TTL.
  const { checkUpdate } = await import('../index.js');
  const cfg = defaultConfig({
    port: 45997, profileDir: os.tmpdir(),
    npmRegistry: 'http://127.0.0.1:9', registryTimeoutMs: 800,
  });
  await checkUpdate(cfg, {});
  const cachedAgain = await checkUpdate(cfg, {});
  check('checkUpdate reuses the TTL cache', cachedAgain.cached, true);
  const forced = await checkUpdate(cfg, { force: true });
  check('check-update force bypasses the cache', forced.cached, false);
  note(`check-update probe outcome against the dead registry: state=${probe.state}, current=${probe.currentVersion ?? 'unknown'}`);
}

// ---------------------------------------------------------------------------
// 5. i18n parity between the two halves of the panel copy
// ---------------------------------------------------------------------------

/** Pull one object literal out of the Client source, skipping quoted strings. */
function objectLiteralAfter(src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) return null;
  let depth = 0;
  let quote = null;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return src.slice(src.indexOf('{', start), i + 1);
  }
  return null;
}

const clientSrc = await fsp.readFile(new URL('../client.js', import.meta.url), 'utf8');
const dictSource = objectLiteralAfter(clientSrc, 'const DICT = ');
check('client dictionary is extractable', typeof dictSource, 'string');
const DICT = dictSource ? new Function(`return (${dictSource});`)() : { en: {}, zh: {} };

const enKeys = Object.keys(DICT.en ?? {}).sort();
const zhKeys = Object.keys(DICT.zh ?? {}).sort();
check('en/zh dictionaries have identical keys', enKeys, zhKeys);
check('every panel string is non-empty', enKeys.every((k) => typeof DICT.en[k] === 'string' && DICT.en[k].length > 0 && typeof DICT.zh[k] === 'string' && DICT.zh[k].length > 0), true);

const usedKeys = new Set();
for (const match of clientSrc.matchAll(/\bt\('([^']+)'\)/g)) usedKeys.add(match[1]);
const missingKeys = [...usedKeys].filter((key) => !(key in (DICT.en ?? {})) || !(key in (DICT.zh ?? {})));
check('every t() key exists in both languages', missingKeys, []);
check('dynamic phase keys exist', Object.keys(DICT.en ?? {}).filter((k) => k.startsWith('phase.')).length, 7);
check('client paints three distinct state colors', ['run', 'fail', 'stop'].every((tone) => clientSrc.includes(`.dswm-phase.${tone}`)), true);
check('sidebar icon is tinted by state', clientSrc.includes('TONE_COLOR[tone]'), true);
check('panel keeps an always-visible entry card', clientSrc.includes('dswm-entry-url'), true);
check('entry card offers copy and open actions', clientSrc.includes('copyToClipboard') && clientSrc.includes("t('entry.open')"), true);
check('entry card distinguishes live / pending / offline', ['live', 'pending', 'offline'].every((kind) => clientSrc.includes(`.dswm-entry-badge.${kind}`)), true);
check('locale registration is one atomic call', /locale\.register\('dshWebManager', \{ en: DICT\.en, zh: DICT\.zh \}\)/.test(clientSrc), true);

for (const [id, label] of [['en', 'english'], ['zh', 'chinese']]) {
  const meta = JSON.parse(await fsp.readFile(new URL(`../locale/${id}.json`, import.meta.url), 'utf8'));
  check(`locale/${id}.json meta title (${label})`, typeof meta?.meta?.title === 'string' && meta.meta.title.length > 0, true);
  check(`locale/${id}.json meta description (${label})`, typeof meta?.meta?.description === 'string' && meta.meta.description.length > 0, true);
}

// ---------------------------------------------------------------------------
// 6. read-only status/logs against the live target
// ---------------------------------------------------------------------------

const statusRes = await call(live.routes, '/dsh-web-manager/api/status');
check('GET status', statusRes.status, 200);
const status = statusRes.json();
check('status has a boolean listening flag', typeof status.listening, 'boolean');
check('status lists degraded capabilities', Array.isArray(status.degraded), true);
check('status exposes a panel state', ['running', 'stopped', 'failed', 'foreign'].includes(status.state), true);
check('status reports the host platform', status.platform, process.platform);
check('status says which layer chose the boot command',
  ['config', 'env', 'platform'].includes(status.config?.commandSource), true);
check('status reports the platform PATH delimiter', status.config?.pathDelimiter, delimiterOf(process.platform));
check('status keeps a platform-correct PATH head',
  Array.isArray(status.isolation?.pathHead) && status.isolation.pathHead.every((entry) => typeof entry === 'string' && entry.length > 0),
  true);
note(`platform ${process.platform}: state ${status.state}, command from ${status.config?.commandSource}, `
  + `listener ${status.listener ? `pid ${status.listener.pid}` : 'none'}, `
  + `inspection ${status.degraded.length ? status.degraded.join('+') : 'available'}`);
const logs = JSON.parse(await live.tool.execute({ action: 'logs', lines: 5 }, {}));
check('logs readable', logs.exists, true);

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

for (const result of results) {
  if (result.note !== undefined) {
    console.log(`  ·  ${result.note}`);
    continue;
  }
  console.log(`${result.pass ? 'PASS' : 'FAIL'}  ${result.name}  (got ${JSON.stringify(result.actual)})`);
}
const checks = results.filter((r) => r.note === undefined);
const failed = checks.filter((r) => !r.pass).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
console.log(
  `dsh web target ${status.target.host}:${status.target.port} — ${status.listening ? (status.foreign ? 'external listener' : 'running') : 'stopped'}`
  + `${status.managed ? `, managed pid ${status.managed.pid}` : ''}`
  + `${status.readyUrl ? `, ${status.readyUrl}` : ''}`,
);
if (status.degraded?.length) console.log(`degraded: ${status.degraded.join(', ')}`);
process.exit(failed === 0 ? 0 : 1);
