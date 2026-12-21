/**
 * Client half of @mars.liu/dsh-web-launcher.
 *
 * Registers a sidebar panel icon and a central management panel:
 *   - live status of the standalone CLI `dsh web` server (polled over the
 *     plugin's own loopback, same-origin routes);
 *   - start / restart / stop buttons and an "open web UI" link;
 *   - a tailing log viewer with a filter and auto refresh.
 * All text goes through the Client locale service; all colors are
 * `--dsw-alias-*` theme tokens so the panel follows the host theme.
 */
window.__ModuleLoader__.load({
  id: '@mars.liu/dsh-web-launcher',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const ROUTE_ROOT = 'dsh-web-manager/api';

    const DICT = {
      en: {
        'panel.label': 'Web manager',
        'title': 'Dsh Web manager',
        'subtitle': 'Standalone CLI dsh web server, isolated from Desktop',
        'btn.start': 'Start',
        'btn.restart': 'Restart',
        'btn.stop': 'Stop',
        'btn.refresh': 'Refresh',
        'phase.running': 'Running',
        'phase.stopped': 'Stopped',
        'phase.failed': 'Start failed',
        'phase.foreign': 'External process',
        'phase.exited': 'Exited',
        'phase.checking': 'Checking…',
        'phase.working': 'Working…',
        'failure.title': 'Last start failed',
        'failure.hint': 'Fix the cause above (the log below has the details), then press Start again. The red state clears once the server runs or is stopped.',
        'label.port': 'Port',
        'label.pid': 'Process',
        'label.uptime': 'Uptime',
        'label.http': 'HTTP probe',
        'label.profile': 'Profile directory',
        'label.log': 'Log file',
        'label.command': 'Boot command',
        'label.isolation': 'Isolated env keys',
        'label.path': 'PATH head',
        'label.platform': 'Platform',
        'source.config': 'from config',
        'source.env': 'from env',
        'source.platform': 'platform default',
        'entry.title': 'Access URL',
        'entry.badge.live': 'Live',
        'entry.badge.pending': 'Unverified',
        'entry.badge.offline': 'Offline',
        'entry.open': 'Open web UI',
        'entry.copy': 'Copy URL',
        'entry.copied': 'Copied',
        'entry.copyFail': 'Copy failed — select the URL and copy it manually.',
        'entry.hint': 'The ?token= changes on every start. This card keeps the latest working address, even after Desktop restarts.',
        'entry.unverified': 'The server is listening, but this address has not been confirmed yet. Press Refresh; if it still fails, check the log below.',
        'entry.stale': 'The server is not running. This is the last known address; start it again to get a working token — this one has expired.',
        'entry.empty': 'No access URL yet',
        'entry.emptyHint': 'Start the server; the access URL appears here and stays for later re-entry.',
        'entry.emptyRunning': 'The server is running, but no access URL has been found yet. Wait a moment and press Refresh, or check the log below.',
        'foreign.hint': 'An external dsh web process is listening. Because its command line matches `dsh web`, Restart or Stop may take it over; Start will replace it.',
        'degraded.hint': 'Process or port inspection is unavailable (`ps`/`lsof` was denied on macOS and Linux, PowerShell/`netstat` on Windows), so the pid record is trusted as-is. Start and stop still work; taking over an external listener is refused.',
        'log.title': 'Log tail',
        'log.auto': 'Auto refresh',
        'log.reload': 'Reload',
        'log.grep': 'Filter…',
        'log.empty': 'No log lines.',
        'log.truncated': 'Log is large; showing the last 1 MB.',
        'error.prefix': 'Request failed: ',
        'update.title': 'Update check',
        'btn.checkUpdate': 'Check update',
        'update.checking': 'Checking…',
        'update.upToDate': 'Up to date',
        'update.available': 'Update available',
        'update.failed': 'Check failed',
        'update.unknown': 'Version unknown',
        'update.unchecked': 'Not checked yet — press the button to compare with the npm registry.',
        'update.latestIs': 'New version available',
        'update.current': 'Current',
        'update.latest': 'Latest',
        'update.checkedAt': 'Checked',
        'update.cached': 'cached result — press again to force a fresh registry probe',
        'update.howTo': 'Upgrade the CLI itself, then Restart here. The managed server does not pick it up until the process restarts.',
        'update.error': 'The check itself failed (network or registry); the server keeps running.',
      },
      zh: {
        'panel.label': 'Web 管理器',
        'title': 'Dsh Web 管理器',
        'subtitle': '独立 CLI dsh web 服务，与 Desktop 环境隔离',
        'btn.start': '启动',
        'btn.restart': '重启',
        'btn.stop': '停止',
        'btn.refresh': '刷新',
        'phase.running': '运行中',
        'phase.stopped': '已停止',
        'phase.failed': '启动失败',
        'phase.foreign': '外部进程',
        'phase.exited': '已退出',
        'phase.checking': '检查中…',
        'phase.working': '执行中…',
        'failure.title': '上次启动失败',
        'failure.hint': '请按上方原因排查（下方日志中有详细信息），然后重新启动；服务恢复运行或手动停止后，红色状态会自动清除。',
        'label.port': '端口',
        'label.pid': '进程',
        'label.uptime': '运行时长',
        'label.http': 'HTTP 探测',
        'label.profile': 'Profile 目录',
        'label.log': '日志文件',
        'label.command': '启动命令',
        'label.isolation': '隔离环境变量',
        'label.path': 'PATH 前缀',
        'label.platform': '平台',
        'source.config': '来自配置',
        'source.env': '来自环境变量',
        'source.platform': '平台默认值',
        'entry.title': '访问地址',
        'entry.badge.live': '有效',
        'entry.badge.pending': '未验证',
        'entry.badge.offline': '已离线',
        'entry.open': '打开 Web UI',
        'entry.copy': '复制地址',
        'entry.copied': '已复制',
        'entry.copyFail': '复制失败——请手动选中地址后复制。',
        'entry.hint': '每次启动 ?token= 都会变化；这里始终保留最近一次可用的地址，Desktop 重启后也不会丢。',
        'entry.unverified': '服务正在监听，但这个地址尚未确认可用。可点「刷新」重试；仍然不行就检查下方日志。',
        'entry.stale': '服务当前未运行。这是上一次的地址；重新启动后才能使用（该 token 已失效）。',
        'entry.empty': '暂无访问地址',
        'entry.emptyHint': '启动服务后，访问地址会固定显示在这里，方便随时重新进入。',
        'entry.emptyRunning': '服务已运行，但暂时没有从日志中找到访问地址。稍等后点「刷新」，或检查下方日志。',
        'foreign.hint': '当前有一个外部 dsh web 进程在监听。由于其命令行匹配 `dsh web`，重启/停止可以接管它，启动也会先替换它。',
        'degraded.hint': '进程或端口信息不可用（macOS/Linux 上的 `ps`/`lsof`，Windows 上的 PowerShell/`netstat` 被拒绝），当前直接信任 pid 记录。启动/停止仍可用；不会接管外部监听进程。',
        'log.title': '日志末尾',
        'log.auto': '自动刷新',
        'log.reload': '重新加载',
        'log.grep': '过滤…',
        'log.empty': '暂无日志。',
        'log.truncated': '日志较大，仅显示最后 1 MB。',
        'error.prefix': '请求失败：',
        'update.title': '更新检查',
        'btn.checkUpdate': '检查更新',
        'update.checking': '检查中…',
        'update.upToDate': '已是最新',
        'update.available': '有新版本',
        'update.failed': '检查失败',
        'update.unknown': '版本未知',
        'update.unchecked': '尚未检查——点击按钮与 npm registry 比较。',
        'update.latestIs': '有新版本可用',
        'update.current': '当前版本',
        'update.latest': '最新版本',
        'update.checkedAt': '检查时间',
        'update.cached': '缓存结果——再次点击可强制重新查询 registry',
        'update.howTo': '升级 CLI 本体后在这里点「重启」生效；进程不重启不会加载新版本。',
        'update.error': '检查本身失败（网络或 registry 问题），不影响服务运行。',
      },
    };

    const CSS = `
.dswm-root{display:flex;flex-direction:column;gap:14px;height:100%;overflow-y:auto;box-sizing:border-box;padding:20px 24px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.45;}
.dswm-header{display:flex;flex-direction:column;gap:10px;}
.dswm-title-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.dswm-title{font-size:16px;font-weight:600;margin:0;}
.dswm-dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none;}
.dswm-dot.run{background:var(--dsw-alias-state-success-primary);}
.dswm-dot.stop{background:var(--dsw-alias-state-idle-primary);}
.dswm-dot.warn{background:var(--dsw-alias-state-warn-primary);}
.dswm-dot.fail{background:var(--dsw-alias-state-error-primary);}
.dswm-phase{display:inline-flex;align-items:center;border:1px solid transparent;border-radius:999px;padding:1px 9px;font-size:11.5px;font-weight:600;white-space:nowrap;}
.dswm-phase.run{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);}
.dswm-phase.stop{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);}
.dswm-phase.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);}
.dswm-phase.fail{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);}
.dswm-sub{color:var(--dsw-alias-label-secondary);font-size:12px;}
.dswm-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}
.dswm-entry{display:flex;flex-direction:column;gap:7px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1);}
.dswm-entry.live{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,var(--dsw-alias-border-l1));}
.dswm-entry.empty{border-style:dashed;}
.dswm-entry-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}
.dswm-entry-title{font-weight:600;}
.dswm-entry-badge{display:inline-flex;align-items:center;border:1px solid transparent;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:600;white-space:nowrap;}
.dswm-entry-badge.live{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);}
.dswm-entry-badge.pending{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);}
.dswm-entry-badge.offline{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);}
.dswm-entry-badge.update{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);}
.dswm-entry.update{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 55%,var(--dsw-alias-border-l1));}
.dswm-entry-tools{display:flex;gap:8px;align-items:center;margin-left:auto;}
.dswm-entry-url{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.5;word-break:break-all;color:var(--dsw-alias-brand-primary);text-decoration:none;user-select:all;}
.dswm-entry-url:hover{text-decoration:underline;}
.dswm-entry-url.empty{font-family:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);user-select:none;}
.dswm-entry-hint{font-size:12px;color:var(--dsw-alias-label-secondary);}
.dswm-entry-hint.fail{color:var(--dsw-alias-state-error-primary);}
.dswm-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 14px;font-size:13px;cursor:pointer;}
.dswm-btn.sm{padding:3px 10px;font-size:12px;}
a.dswm-btn{display:inline-flex;align-items:center;text-decoration:none;}
.dswm-btn:hover{border-color:var(--dsw-alias-border-l2);}
.dswm-btn:disabled{opacity:.5;cursor:default;}
.dswm-btn.primary{background:var(--dsw-alias-brand-primary);border-color:transparent;color:#ffffff;}
.dswm-btn.primary:hover{filter:brightness(1.06);}
.dswm-banner{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);border-radius:8px;padding:8px 12px;}
.dswm-failure{display:flex;flex-direction:column;gap:3px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;padding:9px 12px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);word-break:break-word;}
.dswm-failure-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
.dswm-failure-head strong{color:var(--dsw-alias-state-error-primary);}
.dswm-failure-reason{color:var(--dsw-alias-state-error-primary);}
.dswm-note{border:1px solid var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);border-radius:8px;padding:8px 12px;}
.dswm-grid{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;align-items:baseline;margin:0;}
.dswm-grid dt{color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.dswm-grid dd{margin:0;word-break:break-all;}
.dswm-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;}
.dswm-link{color:var(--dsw-alias-brand-primary);text-decoration:none;}
.dswm-link:hover{text-decoration:underline;}
.dswm-log{display:flex;flex-direction:column;gap:8px;flex:1;min-height:260px;}
.dswm-log-head{display:flex;flex-wrap:wrap;gap:10px;align-items:center;}
.dswm-log-title{font-weight:600;}
.dswm-log-tools{display:flex;gap:8px;align-items:center;margin-left:auto;color:var(--dsw-alias-label-secondary);}
.dswm-input{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:6px;padding:4px 8px;font-size:12px;}
.dswm-pre{margin:0;flex:1;overflow-y:auto;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:var(--dsw-alias-label-primary);}
.dswm-check{display:inline-flex;gap:5px;align-items:center;cursor:pointer;user-select:none;}
`;

    function api(path) {
      if (typeof document === 'undefined') return `/${path}`;
      return new URL(path.replace(/^\/+/, ''), document.baseURI).pathname;
    }

    async function callJson(path, options) {
      const res = await fetch(api(path), options);
      let data = {};
      try { data = await res.json(); } catch { /* non-JSON error body */ }
      if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
      return data;
    }

    function formatUptime(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '—';
      const s = Math.round(seconds);
      const m = Math.floor(s / 60);
      const hh = Math.floor(m / 60);
      if (hh > 0) return `${hh}h ${m % 60}m`;
      if (m > 0) return `${m}m ${s % 60}s`;
      return `${s}s`;
    }

    /** Clipboard with a selection fallback: the Desktop page is not always secure. */
    async function copyToClipboard(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch { /* insecure context or permission denied: fall through */ }
      try {
        if (typeof document === 'undefined') return false;
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', 'readonly');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        area.setSelectionRange(0, area.value.length);
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return ok;
      } catch {
        return false;
      }
    }

    // -----------------------------------------------------------------------
    // shared status store
    // -----------------------------------------------------------------------

    const STATUS_ROUTE = `${ROUTE_ROOT}/status`;
    const PANEL_POLL_MS = 4000;
    const IDLE_POLL_MS = 15000;

    /** Sidebar icon tint per state; the panel reuses the same idea in CSS. */
    const TONE_COLOR = {
      run: 'var(--dsw-alias-state-success-primary)',
      stop: 'var(--dsw-alias-label-secondary)', // idle-primary is too faint to read as an icon in light mode
      fail: 'var(--dsw-alias-state-error-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    };

    function phaseOf(status) {
      if (!status) return 'checking';
      if (status.state === 'running' || status.state === 'failed' || status.state === 'foreign') return status.state;
      // Older Host half: derive the same tri-state from the raw probe.
      if (status.listening) return status.foreign ? 'foreign' : 'running';
      if (status.failure || status.lastStart?.ok === false) return 'failed';
      return 'stopped';
    }

    function toneOf(phase, pending) {
      if (pending) return 'warn';
      if (phase === 'running') return 'run';
      if (phase === 'failed') return 'fail';
      if (phase === 'foreign') return 'warn';
      return 'stop';
    }

    /**
     * One poller shared by the sidebar icon and the panel, so both always paint
     * the same state. The sidebar alone polls slowly; opening the panel makes
     * the same poller fast. Requests are skipped while the page is hidden and
     * the timer stops entirely when nothing is subscribed.
     */
    function createStatusStore() {
      let snapshot = { status: null, error: null, pending: null };
      const listeners = new Set();
      let timer = null;
      let panelOpen = false;
      let polling = false;

      const emit = (patch) => {
        snapshot = { ...snapshot, ...patch };
        for (const listener of [...listeners]) {
          try { listener(snapshot); } catch { /* one bad subscriber must not starve the rest */ }
        }
      };

      const refresh = async () => {
        if (polling) return;
        polling = true;
        try {
          const data = await callJson(STATUS_ROUTE);
          emit({ status: data, error: null });
        } catch (err) {
          emit({ error: String(err?.message ?? err) });
        } finally {
          polling = false;
        }
      };

      const schedule = () => {
        if (timer !== null) clearInterval(timer);
        timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          refresh();
        }, panelOpen ? PANEL_POLL_MS : IDLE_POLL_MS);
      };

      const onVisible = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') refresh();
      };

      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          if (listeners.size === 1) {
            schedule();
            refresh();
            if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
          }
          return () => {
            listeners.delete(listener);
            if (listeners.size === 0) {
              if (timer !== null) clearInterval(timer);
              timer = null;
              if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
            }
          };
        },
        refresh,
        setPanelOpen(open) {
          if (panelOpen === open) return;
          panelOpen = open;
          if (timer !== null) schedule();
          if (open) refresh();
        },
        beginAction(name) { emit({ pending: name }); },
        endAction() { emit({ pending: null }); },
        setStatus(status) { emit({ status, error: null }); },
        setError(error) { emit({ error: String(error?.message ?? error) }); },
      };
    }

    const statusStore = createStatusStore();

    function useStatusStore() {
      const [snapshot, setSnapshot] = React.useState(statusStore.getSnapshot());
      React.useEffect(() => statusStore.subscribe(setSnapshot), []);
      return snapshot;
    }

    function PanelIcon({ t, size, active }) {
      const { status, pending } = useStatusStore();
      const phase = pending ? 'working' : phaseOf(status);
      const tone = toneOf(phase, pending);
      const label = `${t('panel.label')}: ${pending ? t('phase.working') : t(`phase.${phase}`)}`;
      const dimension = size || 20;
      return h('svg', {
        width: dimension,
        height: dimension,
        viewBox: '0 0 24 24',
        fill: 'none',
        role: 'img',
        'aria-label': label,
        style: { display: 'block', opacity: active ? 1 : 0.92, color: TONE_COLOR[tone] },
      }, [
        h('title', { key: 'title' }, label),
        h('circle', { key: 'g', cx: 10.5, cy: 13.5, r: 6.3, stroke: 'currentColor', 'stroke-width': 1.8 }),
        h('path', {
          key: 'm', d: 'M4.2 13.5h12.6M10.5 7.2c2.7 2.2 2.7 10.4 0 12.6',
          stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round',
        }),
        h('path', {
          key: 'a', d: 'M17 3.6a8.6 8.6 0 0 1 4 5.6',
          stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round',
        }),
        h('path', {
          key: 'h', d: 'M21.6 6.6l-.5-3M21.6 6.6l-3-.4',
          stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }),
      ]);
    }

    function ManagerPage({ t }) {
      const { status, error: statusError, pending } = useStatusStore();
      const [logError, setLogError] = React.useState(null);
      const [logs, setLogs] = React.useState(null);
      const [logLines, setLogLines] = React.useState(200);
      const [grep, setGrep] = React.useState('');
      const [autoRefresh, setAutoRefresh] = React.useState(true);
      const [copyState, setCopyState] = React.useState('idle');
      const [updateInfo, setUpdateInfo] = React.useState(null);
      const [updatePending, setUpdatePending] = React.useState(false);
      const [updateError, setUpdateError] = React.useState(null);
      const preRef = React.useRef(null);
      const firstLoad = React.useRef(true);
      const copyTimer = React.useRef(null);

      const loadLogs = React.useCallback(async (lines, filter) => {
        try {
          const query = new URLSearchParams({ lines: String(lines) });
          if (filter) query.set('grep', filter);
          const data = await callJson(`${ROUTE_ROOT}/logs?${query.toString()}`);
          setLogs(data);
          setLogError(null);
        } catch (err) {
          setLogError(String(err?.message ?? err));
        }
      }, []);

      React.useEffect(() => {
        statusStore.setPanelOpen(true);
        return () => statusStore.setPanelOpen(false);
      }, []);

      // Cheap cold start: reuse whatever the Host half already probed and
      // cached server-side. Older Host halves (pre-upgrade) answer 404 here;
      // that is not an error worth painting.
      React.useEffect(() => {
        let cancelled = false;
        (async () => {
          try {
            const data = await callJson(`${ROUTE_ROOT}/check-update`);
            if (!cancelled && data && data.state) setUpdateInfo(data);
          } catch { /* endpoint missing on the running generation — the button still retries */ }
        })();
        return () => { cancelled = true; };
      }, []);

      const checkUpdateNow = React.useCallback(async () => {
        setUpdatePending(true);
        setUpdateError(null);
        try {
          // The button is the user's manual refresh, so it always bypasses
          // the TTL cache; passive views reuse the cached probe.
          const data = await callJson(`${ROUTE_ROOT}/check-update`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ force: true }),
          });
          setUpdateInfo(data);
        } catch (err) {
          setUpdateError(String(err?.message ?? err));
        } finally {
          setUpdatePending(false);
        }
      }, []);

      React.useEffect(() => {
        if (!firstLoad.current) return;
        firstLoad.current = false;
        loadLogs(logLines, grep);
      }, [loadLogs, logLines, grep]);

      React.useEffect(() => {
        const timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return;
          if (autoRefresh) loadLogs(logLines, grep);
        }, 4000);
        return () => clearInterval(timer);
      }, [autoRefresh, loadLogs, logLines, grep]);

      React.useEffect(() => {
        if (autoRefresh && preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
      }, [logs, autoRefresh]);

      React.useEffect(() => () => {
        if (copyTimer.current) clearTimeout(copyTimer.current);
      }, []);

      const act = React.useCallback(async (name, body) => {
        statusStore.beginAction(name);
        try {
          const result = await callJson(`${ROUTE_ROOT}/${name}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          });
          if (result && result.status) statusStore.setStatus(result.status);
          else if (result && result.ready === false) await statusStore.refresh();
          await loadLogs(logLines, grep);
        } catch (err) {
          statusStore.setError(err);
        } finally {
          statusStore.endAction();
        }
      }, [loadLogs, logLines, grep]);

      const error = logError || statusError;
      const working = pending !== null;
      const phase = working ? 'working' : phaseOf(status);
      const tone = toneOf(phase, working);
      const exited = phase === 'failed' && status?.failure?.reason === 'exited';
      const phaseText = working ? t('phase.working') : exited ? t('phase.exited') : t(`phase.${phase}`);
      const pidText = status
        ? (status.managed ? `pid ${status.managed.pid}${status.foreign && status.listener ? ` (listener pid ${status.listener.pid})` : ''}`
          : status.listener ? `pid ${status.listener.pid} (external)` : '—')
        : '—';

      // The entry address is the panel's anchor: keep showing the last known
      // one when the server is down, but never claim it is live without the
      // Host half's token probe.
      const readyUrl = status?.readyUrl || null;
      const readyLive = status
        ? (typeof status.readyUrlLive === 'boolean' ? status.readyUrlLive : Boolean(status.listening && readyUrl))
        : false;
      const readyBadge = !readyUrl ? null : readyLive ? 'live' : status?.listening ? 'pending' : 'offline';
      const readyHint = readyUrl
        ? (readyLive ? t('entry.hint') : status?.listening ? t('entry.unverified') : t('entry.stale'))
        : status?.listening ? t('entry.emptyRunning') : t('entry.emptyHint');

      const copy = async () => {
        if (!readyUrl) return;
        const ok = await copyToClipboard(readyUrl);
        setCopyState(ok ? 'ok' : 'fail');
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopyState('idle'), 2500);
      };

      const entryCard = h('div', { className: `dswm-entry ${readyLive ? 'live' : readyUrl ? 'stale' : 'empty'}` }, [
        h('div', { className: 'dswm-entry-head' }, [
          h('span', { className: 'dswm-entry-title' }, t('entry.title')),
          readyBadge
            ? h('span', { className: `dswm-entry-badge ${readyBadge}` },
              t(`entry.badge.${readyBadge}`))
            : null,
          h('span', { className: 'dswm-entry-tools' }, [
            readyUrl
              ? h('button', {
                type: 'button',
                className: 'dswm-btn sm',
                onClick: copy,
                title: t('entry.copy'),
              }, t(copyState === 'ok' ? 'entry.copied' : 'entry.copy'))
              : null,
            readyUrl
              ? h('a', {
                className: 'dswm-btn sm primary',
                href: readyUrl,
                target: '_blank',
                rel: 'noreferrer',
                title: readyUrl,
              }, t('entry.open'))
              : null,
          ]),
        ]),
        readyUrl
          ? h('a', { className: 'dswm-entry-url', href: readyUrl, target: '_blank', rel: 'noreferrer', title: readyUrl }, readyUrl)
          : h('div', { className: 'dswm-entry-url empty' }, t('entry.empty')),
        h('div', { className: `dswm-entry-hint${copyState === 'fail' ? ' fail' : ''}` },
          copyState === 'fail' ? t('entry.copyFail') : readyHint),
      ]);

      const rows = [];
      const row = (label, value, code) => rows.push(
        h('dt', { key: `${label}-k` }, label),
        h('dd', { key: `${label}-v`, className: code ? 'dswm-code' : undefined }, value),
      );
      // Which layer supplied the boot command is the first thing to check when
      // an installation overrides the platform default.
      const commandSource = status?.config?.commandSource;
      const commandSourceLabel = commandSource ? t(`source.${commandSource}`) : null;
      row(t('label.platform'), status ? String(status.platform ?? '—') : '—', true);
      row(t('label.port'), status ? `${status.target.host}:${status.target.port}` : '—', true);
      row(t('label.pid'), pidText);
      row(t('label.uptime'), status ? formatUptime(status.uptimeSeconds) : '—');
      row(t('label.http'), status ? (status.httpStatus ? `HTTP ${status.httpStatus}` : status.listening ? 'listening' : '—') : '—');
      row(t('label.profile'), status ? status.target.profileDir : '—', true);
      row(t('label.log'), status ? status.target.logFile : '—', true);
      row(t('label.command'), status
        ? `${status.target.command.join(' ')}${commandSourceLabel ? ` · ${commandSourceLabel}` : ''}`
        : '—', true);
      row(t('label.isolation'), status ? status.isolation.envKeys.join(', ') : '—', true);
      row(t('label.path'), status ? status.isolation.pathHead.join(' : ') : '—', true);

      return h('div', { className: 'dswm-root' }, [
        h('style', null, CSS),
        h('div', { className: 'dswm-header' }, [
          h('div', { className: 'dswm-title-row' }, [
            h('span', { className: `dswm-dot ${tone}`, 'aria-hidden': true }),
            h('h1', { className: 'dswm-title' }, t('title')),
            h('span', { className: `dswm-phase ${tone}` }, phaseText),
            h('span', { className: 'dswm-sub' }, t('subtitle')),
          ]),
          entryCard,
          h('div', { className: 'dswm-actions' }, [
            h('button', {
              className: 'dswm-btn primary', disabled: working,
              onClick: () => act('start', {}), title: t('btn.start'),
            }, t('btn.start')),
            h('button', {
              className: 'dswm-btn primary', disabled: working,
              onClick: () => act('restart', {}),
            }, t('btn.restart')),
            h('button', {
              className: 'dswm-btn', disabled: working,
              onClick: () => act('stop', { force: true }),
            }, t('btn.stop')),
            h('button', { className: 'dswm-btn', disabled: working, onClick: () => { statusStore.refresh(); loadLogs(logLines, grep); } }, t('btn.refresh')),
            h('button', {
              className: 'dswm-btn', disabled: working || updatePending,
              onClick: checkUpdateNow, title: t('update.title'),
            }, updatePending ? t('update.checking') : t('btn.checkUpdate')),
          ]),
          (() => {
            const state = updateInfo?.state ?? null;
            // Same semantic colors as the state machine: green = fine,
            // amber = attention (a new version), neutral/dashed = idle or failed.
            const updateBadge = state === 'up-to-date' ? ['live', t('update.upToDate')]
              : state === 'update-available' ? ['update', t('update.available')]
              : state === 'check-failed' || state === 'unknown-current' ? ['offline', state === 'check-failed' ? t('update.failed') : t('update.unknown')]
              : null;
            const npmPackage = updateInfo?.package || '@deepseek-ai/dsh';
            const hint = updateError
              ? `${t('error.prefix')}${updateError}`
              : !state ? t('update.unchecked')
                : state === 'check-failed' ? `${t('update.error')}${updateInfo?.error ? ` — ${updateInfo.error}` : ''}`
                  : state === 'unknown-current' ? (updateInfo?.error ?? t('update.error'))
                    : state === 'update-available' ? t('update.howTo')
                      : updateInfo?.cached ? t('update.cached')
                        : '';
            const meta = [];
            if (state) {
              meta.push(`${t('update.current')}: ${updateInfo.currentVersion ?? '—'}`);
              if (updateInfo.latestVersion) meta.push(`${t('update.latest')}: ${updateInfo.latestVersion}`);
              if (updateInfo.checkedAt) meta.push(`${t('update.checkedAt')}: ${new Date(updateInfo.checkedAt).toLocaleString()}`);
            }
            return h('div', { className: `dswm-entry ${state === 'update-available' ? 'update' : 'empty'}` }, [
              h('div', { className: 'dswm-entry-head' }, [
                h('span', { className: 'dswm-entry-title' }, t('update.title')),
                updateBadge ? h('span', { className: `dswm-entry-badge ${updateBadge[0]}` }, updateBadge[1]) : null,
              ]),
              state === 'update-available'
                ? h('div', { className: 'dswm-code' }, `npm install -g ${npmPackage}@latest`)
                : meta.length
                  ? h('div', { className: 'dswm-sub' }, meta.join('  ·  '))
                  : null,
              hint ? h('div', { className: `dswm-entry-hint${updateError ? ' fail' : ''}` }, hint) : null,
            ]);
          })(),
        ]),
        error ? h('div', { className: 'dswm-banner', role: 'alert' }, `${t('error.prefix')}${error}`) : null,
        status && phase === 'failed' && status.failure
          ? h('div', { className: 'dswm-failure', role: 'status' }, [
            h('div', { className: 'dswm-failure-head' }, [
              h('strong', null, t('failure.title')),
              status.failure.reason
                ? h('code', { className: 'dswm-code dswm-failure-reason' }, status.failure.reason)
                : null,
              Number.isInteger(status.failure.exitCode)
                ? h('code', { className: 'dswm-code' }, `exit ${status.failure.exitCode}`)
                : null,
            ]),
            status.failure.detail ? h('div', { className: 'dswm-sub' }, status.failure.detail) : null,
            h('div', { className: 'dswm-sub' }, t('failure.hint')),
          ])
          : null,
        status && status.foreign ? h('div', { className: 'dswm-note' }, t('foreign.hint')) : null,
        status && Array.isArray(status.degraded) && status.degraded.length
          ? h('div', { className: 'dswm-note' }, t('degraded.hint'))
          : null,
        h('dl', { className: 'dswm-grid' }, rows),
        h('div', { className: 'dswm-log' }, [
          h('div', { className: 'dswm-log-head' }, [
            h('span', { className: 'dswm-log-title' }, t('log.title')),
            h('span', { className: 'dswm-log-tools' }, [
              h('label', { className: 'dswm-check' }, [
                h('input', {
                  type: 'checkbox', checked: autoRefresh,
                  onChange: (e) => setAutoRefresh(e.target.checked),
                }),
                t('log.auto'),
              ]),
              h('select', {
                className: 'dswm-input', value: String(logLines),
                onChange: (e) => { const n = Number(e.target.value); setLogLines(n); loadLogs(n, grep); },
                'aria-label': t('log.title'),
              }, [200, 500, 1000, 2000].map((n) => h('option', { key: n, value: String(n) }, String(n)))),
              h('input', {
                className: 'dswm-input', type: 'search', placeholder: t('log.grep'), value: grep,
                onChange: (e) => setGrep(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter') loadLogs(logLines, grep); },
              }),
              h('button', { className: 'dswm-btn', onClick: () => loadLogs(logLines, grep) }, t('log.reload')),
            ]),
          ]),
          logs && logs.truncated ? h('div', { className: 'dswm-sub' }, t('log.truncated')) : null,
          h('pre', { className: 'dswm-pre', ref: preRef },
            logs && logs.lines.length ? logs.lines.join('\n') : t('log.empty')),
        ]),
      ]);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale;
        let t = (key) => (DICT.en[key] ?? key);
        if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
          try {
            // One call with both baseline locales: the namespace either gets
            // both dictionaries or neither, so a partial registration can never
            // surface as raw keys in one language. `en` also gates the fallback
            // chain, so it must ship alongside `zh`.
            locale.register('dshWebManager', { en: DICT.en, zh: DICT.zh });
            t = locale.bind('dshWebManager');
          } catch {
            t = (key) => (DICT.en[key] ?? key);
          }
        }

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: 'dsh-web-manager', order: 60, label: () => t('panel.label') },
          (props) => h(PanelIcon, { t, size: props?.size, active: props?.active }),
        ));

        ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: 'dsh-web-manager' },
          (props) => h(ManagerPage, { t, panelInfo: props?.panelInfo }),
        ));
      },
    };
  },
});
