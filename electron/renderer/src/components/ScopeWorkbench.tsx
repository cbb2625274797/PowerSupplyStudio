import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CirclePlay,
  Crosshair,
  Disc3,
  Eraser,
  Eye,
  EyeOff,
  Grid3X3,
  Minus,
  MousePointer2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Rows3,
  Square,
  Waves,
} from 'lucide-react';
import type { PageContext } from '../pageTypes';
import { Dropdown } from './Dropdown';
import { ScopeChart, type ScopeChartHandle } from './ScopeChart';
import {
  DEFAULT_VISIBLE_CHANNELS,
  EMPTY_CHANNEL_STATS,
  SCOPE_CHANNELS,
  SCOPE_SETTINGS_KEY,
  LEGACY_SMOOTH_SCROLL_KEY,
  SCOPE_STATISTICS,
  TIME_BASES,
  createEmptyStatsMap,
  loadScopeSettings,
  formatChannelValue,
  formatDuration,
  formatTimeBaseButton,
  type ScopeChannelKey,
  type ScopeLimitLine,
  type ScopeStatisticKey,
  type ScopeSettings,
  type ScopeStatsMap,
} from './scopeModel';

function readScopeSettings() {
  try {
    return loadScopeSettings(window.localStorage);
  } catch {
    return loadScopeSettings(null);
  }
}

interface ScopeWorkbenchProps {
  context: PageContext;
}

function buildScopeLimits(context: PageContext): ScopeLimitLine[] {
  const state = context.snapshot?.state;
  const preview = context.isPreview === true;
  const source = preview ? 'preview' : state?.sourceKind;
  if (source !== 'preview' && source !== 'simulation' && source !== 'hardware') return [];
  const lines: ScopeLimitLine[] = [];
  const add = (channel: ScopeChannelKey, value: number | null | undefined, label: string) => {
    if (value != null && Number.isFinite(value)) lines.push({ channel, value, label });
  };
  const setpoint = preview ? context.previewState?.setpoint : state?.setpoint;
  if (setpoint) {
    // Voltage setpoint is the CV target, not a warning limit; only mark the current limit.
    add('currentA', setpoint.currentLimitA, '电流限制');
  }
  if (source === 'preview' || source === 'simulation') {
    const protections = preview ? { ovpV: 36, ocpA: 5, otpC: 65, oppW: null } : state?.protections;
    if (protections) {
      add('voltageV', protections.ovpV, 'OVP');
      add('currentA', protections.ocpA, 'OCP');
      add('powerW', protections.oppW, 'OPP');
      add('temperatureC', protections.otpC, 'OTP');
    }
  } else {
    const group = context.dp200?.active;
    const system = context.dp200?.system?.settings;
    if (group) {
      add('voltageV', group.ovpMillivolts / 1000, 'OVP');
      add('currentA', group.ocpMilliamps / 1000, 'OCP');
    }
    if (system) {
      add('powerW', system.overpowerDeciwatts / 10, 'OPP');
      add('temperatureC', system.overheatCelsius, 'OTP');
    }
  }
  return lines;
}

// Only a confirmed list may clear a missing file. Keep '' distinct from first discovery.
export function useReplaySelection(context: PageContext) {
  const { state, replayFiles } = context.snapshot;
  const [fileName, setReplayFile] = useState<string | null>(null);
  const filesReady = context.pageReady?.replayFiles;
  const replayFile = fileName ?? replayFiles[0]?.fileName ?? '';
  const listed = !!replayFile && replayFiles.some(file => file.fileName === replayFile);
  useEffect(() => {
    if (filesReady && replayFile) setReplayFile(listed ? replayFile : '');
  }, [filesReady, replayFile, listed]);
  const canReplay = !!state && filesReady && listed && context.hostAvailable && !context.isPreview
    && !context.loading && context.busyAction === null && !state.isBusy && !state.isScanning
    && state.connection.mode !== 'connecting' && !state.recording && !state.isAutomationRunning && !state.isReplaying;
  return { replayFile, setReplayFile, filesReady, canReplay };
}

export function ScopeWorkbench({ context }: ScopeWorkbenchProps) {
  const chartRef = useRef<ScopeChartHandle>(null);
  const [initialSettings] = useState(readScopeSettings);
  const [visibleChannels, setVisibleChannels] = useState<ScopeChannelKey[]>(initialSettings.visibleChannels);
  const [enabledStatistics, setEnabledStatistics] = useState<ScopeStatisticKey[]>(initialSettings.enabledStatistics);
  const [windowSeconds, setWindowSeconds] = useState(initialSettings.windowSeconds);
  const [paused, setPaused] = useState(false);
  const [showCursors, setShowCursors] = useState(false);
  const [cursorChannel, setCursorChannel] = useState<ScopeChannelKey>(initialSettings.cursorChannel);
  const [stacked, setStacked] = useState(initialSettings.stacked);
  const [showGrid, setShowGrid] = useState(initialSettings.showGrid);
  const [smoothScroll, setSmoothScroll] = useState(initialSettings.smoothScroll);
  const [highlightChannel, setHighlightChannel] = useState<ScopeChannelKey | null>(null);
  const [stats, setStats] = useState<ScopeStatsMap>(createEmptyStatsMap);
  const [viewInfo, setViewInfo] = useState(`${formatDuration(initialSettings.windowSeconds)} / 屏`);
  const [manualYChannels, setManualYChannels] = useState<ScopeChannelKey[]>([]);

  const persistScopeSettings = (overrides: Partial<ScopeSettings> = {}) => {
    try {
      window.localStorage.setItem(SCOPE_SETTINGS_KEY, JSON.stringify({
        version: 1,
        windowSeconds,
        visibleChannels,
        enabledStatistics,
        stacked,
        showGrid,
        smoothScroll,
        cursorChannel,
        ...overrides,
      }));
      window.localStorage.setItem(LEGACY_SMOOTH_SCROLL_KEY, String(overrides.smoothScroll ?? smoothScroll));
    } catch {
      // Storage unavailable: keep the in-memory settings for this session.
    }
  };
  /* Persist presentation choices only; measured values, pause and cursor geometry stay live. */
  useEffect(() => {
    persistScopeSettings();
  }, [windowSeconds, visibleChannels, enabledStatistics, stacked, showGrid, smoothScroll, cursorChannel]);
  const { replayFile, setReplayFile, filesReady, canReplay } = useReplaySelection(context);

  const state = context.snapshot.state;
  const busy = context.busyAction !== null;
  const replayFiles = context.snapshot.replayFiles;
  const recording = context.isPreview ? context.previewState.recording : state?.recording ?? null;
  const isReplaying = state?.isReplaying === true;
  const visibleDefs = useMemo(
    () => SCOPE_CHANNELS.filter((channel) => visibleChannels.includes(channel.key)),
    [visibleChannels],
  );
  const limitLines = useMemo(() => buildScopeLimits(context), [
    context.isPreview,
    context.previewState?.setpoint?.currentLimitA,
    state?.sourceKind,
    state?.setpoint?.currentLimitA,
    state?.protections?.ovpV, state?.protections?.ocpA, state?.protections?.oppW, state?.protections?.otpC,
    context.dp200?.active?.ovpMillivolts, context.dp200?.active?.ocpMilliamps,
    context.dp200?.system?.settings?.overpowerDeciwatts, context.dp200?.system?.settings?.overheatCelsius,
  ]);
  const activeTimeBaseIndex = useMemo(() => {
    let bestIndex = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    TIME_BASES.forEach((value, index) => {
      const distance = Math.abs(value - windowSeconds);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    });
    return bestIndex;
  }, [windowSeconds]);

  useEffect(() => {
    if (visibleDefs.length > 0 && !visibleDefs.some((channel) => channel.key === cursorChannel)) {
      setCursorChannel(visibleDefs[0].key);
    }
  }, [visibleDefs, cursorChannel]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || target?.closest('[role="combobox"], [role="listbox"]')) return;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || target.isContentEditable) return;
        if ((tag === 'BUTTON' || tag === 'A') && (event.key === ' ' || event.key === 'Enter')) return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      switch (event.key) {
        case ' ':
          event.preventDefault();
          setPaused((value) => !value);
          break;
        case 'c':
        case 'C':
          setShowCursors((value) => !value);
          break;
        case 'g':
        case 'G':
          setShowGrid((value) => !value);
          break;
        case 'r':
        case 'R':
          setPaused(false);
          break;
        case 'Escape':
          if (showCursors) chartRef.current?.clearCursors();
          break;
        case '+':
        case '=':
          event.preventDefault();
          chartRef.current?.zoomStep(1);
          break;
        case '-':
        case '_':
          event.preventDefault();
          chartRef.current?.zoomStep(-1);
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [showCursors]);

  const toggleChannel = (key: ScopeChannelKey) => {
    setVisibleChannels((current) => {
      if (current.includes(key)) return current.filter((item) => item !== key);
      return SCOPE_CHANNELS.filter((channel) => channel.key === key || current.includes(channel.key)).map((channel) => channel.key);
    });
  };
  const showAllChannels = () => setVisibleChannels(SCOPE_CHANNELS.map((channel) => channel.key));
  const resetChannels = () => setVisibleChannels(DEFAULT_VISIBLE_CHANNELS);
  const toggleStatistic = (key: ScopeStatisticKey) => {
    const enabled = enabledStatistics.includes(key);
    setEnabledStatistics((current) => enabled
      ? current.filter((item) => item !== key)
      : SCOPE_STATISTICS.filter((statistic) => statistic.key === key || current.includes(statistic.key)).map((statistic) => statistic.key));
    setStats((current) => {
      const next = { ...current };
      for (const channel of SCOPE_CHANNELS) {
        next[channel.key] = { ...current[channel.key], [key]: null };
      }
      return next;
    });
  };
  const allVisible = visibleChannels.length === SCOPE_CHANNELS.length;
  const defaultChannels = visibleChannels.length === DEFAULT_VISIBLE_CHANNELS.length
    && DEFAULT_VISIBLE_CHANNELS.every((key) => visibleChannels.includes(key));

  const gestureHint = showCursors
    ? '左键拖动波形平移 · 拖顶部三角移动 X 游标 · 拖左侧三角移动 Y 游标 · Shift+滚轮缩放纵轴 · 右键清除'
    : paused
      ? '滚轮缩放时基 · 拖动平移 · Shift+滚轮缩放纵轴 · Shift+拖动平移纵轴 · 双击回到实时'
      : '滚轮缩放时基 · 实时跟随最新点 · 拖动可暂停并平移 · Shift+滚轮缩放纵轴';

  const selectTimeBase = (seconds: number) => {
    setWindowSeconds(seconds);
  };

  const toggleSmoothScroll = () => {
    const next = !smoothScroll;
    setSmoothScroll(next);
    persistScopeSettings({ smoothScroll: next });
  };

  const toggleRecording = () => {
    context.runAction(
      recording ? '停止录制' : '开始录制',
      () => window.pss.setRecording(!recording),
      () => context.setPreviewRecording(!recording),
    );
  };

  return (
    <div className="scope-workbench">
      <section className="panel glass-panel scope-chart-panel">
        <div className="panel-heading scope-chart-heading">
          <div className="section-title-row">
            <div className="section-title-icon"><Activity size={15} /></div>
            <div>
              <h2>多通道示波器</h2>
              <span className="scope-view-info">{viewInfo}</span>
            </div>
          </div>
          <div className="scope-chart-actions">
            <div
              className="scope-y-inline"
              role="group"
              aria-label="纵轴缩放控制"
              title={manualYChannels.length > 0 ? `${manualYChannels.length} 路通道手动量程` : '所有通道自动量程'}
            >
              <span className="scope-y-inline-label">纵轴</span>
              <button
                className="scope-y-inline-button"
                onClick={() => chartRef.current?.zoomY(1.25, 0.5)}
                title="纵轴缩小（也可在波形上 Shift+向下滚轮）"
                aria-label="纵轴缩小"
              >
                <Minus size={13} />
              </button>
              <button
                className="scope-y-inline-button"
                onClick={() => chartRef.current?.zoomY(0.8, 0.5)}
                title="纵轴放大（也可在波形上 Shift+向上滚轮）"
                aria-label="纵轴放大"
              >
                <Plus size={13} />
              </button>
              <button
                className="scope-y-inline-button scope-y-inline-reset"
                onClick={() => chartRef.current?.resetY()}
                disabled={manualYChannels.length === 0}
                title="恢复所有通道自动量程（也可在波形上 Shift+双击单轨复位）"
              >
                自适应
              </button>
              <span className={`scope-y-inline-state ${manualYChannels.length > 0 ? 'is-manual' : ''}`} aria-live="polite">
                {manualYChannels.length > 0 ? `${manualYChannels.length} 路手动` : '自动量程'}
              </span>
            </div>
            <span className="scope-action-divider" aria-hidden="true" />
            <button
              className={`button button-small ${paused ? 'button-primary' : 'button-secondary'}`}
              onClick={() => setPaused((value) => !value)}
              title="暂停或继续（空格键）"
            >
              {paused ? <Play size={13} /> : <Pause size={13} />}
              {paused ? '继续' : '暂停'}
            </button>
            <button
              className={`button button-small ${showCursors ? 'scope-tool-active' : 'button-secondary'}`}
              onClick={() => setShowCursors((value) => !value)}
              title="显示或隐藏测量游标（C）"
              aria-pressed={showCursors}
            >
              <Crosshair size={13} />游标
            </button>
            {showCursors && (
              <>
                <button className="button button-small button-secondary" onClick={() => chartRef.current?.resetCursors()} title="重置游标到默认位置">
                  <RotateCcw size={13} />重置
                </button>
                <button className="button button-small button-secondary" onClick={() => chartRef.current?.clearCursors()} title="清除游标（Esc / 右键图表）">
                  <Eraser size={13} />清除
                </button>
              </>
            )}
            <button
              className={`button button-small ${showGrid ? 'scope-tool-active' : 'button-secondary'}`}
              onClick={() => setShowGrid((value) => !value)}
              title="显示或隐藏网格（G）"
              aria-pressed={showGrid}
            >
              <Grid3X3 size={13} />网格
            </button>
            <button
              className={`button button-small ${smoothScroll ? 'scope-tool-active' : 'button-secondary'}`}
              onClick={toggleSmoothScroll}
              title="在两批采样之间平滑移动时间轴，不改变采样值；关闭或系统减少动画时直接跟随最新点"
              aria-pressed={smoothScroll}
            >
              平滑滚动
            </button>
            <button
              className="button button-small button-secondary"
              onClick={() => setPaused(false)}
              disabled={!paused}
              title="返回实时跟随（R 或双击图表）"
            >
              <RotateCcw size={13} />回到实时
            </button>
          </div>
        </div>

        <div className="scope-channel-legend" aria-label="通道图例与快速切换">
          {SCOPE_CHANNELS.map((channel) => {
            const visible = visibleChannels.includes(channel.key);
            const channelStats = stats[channel.key] ?? EMPTY_CHANNEL_STATS;
            return (
              <button
                key={channel.key}
                className={`channel-pill scope-channel-pill ${visible ? `channel-${channel.tone}` : 'is-muted'}`}
                aria-pressed={visible}
                title={`${visible ? '点击隐藏' : '点击显示'}${channel.label}通道${visible ? ' · 叠加模式悬停可突出曲线' : ''}`}
                onMouseEnter={() => visible && setHighlightChannel(channel.key)}
                onMouseLeave={() => setHighlightChannel((current) => current === channel.key ? null : current)}
                onClick={() => toggleChannel(channel.key)}
              >
                <i />
                <span>{channel.label}</span>
                {visible && <strong>{formatChannelValue(channel, channelStats.last)}</strong>}
                {visible && <small>{channel.unit}</small>}
              </button>
            );
          })}
        </div>

        <ScopeChart
          ref={chartRef}
          samples={context.snapshot.samples}
          sampleEpoch={context.snapshot.sampleEpoch}
          visibleChannels={visibleChannels}
          enabledStatistics={enabledStatistics}
          windowSeconds={windowSeconds}
          paused={paused}
          onPausedChange={setPaused}
          showCursors={showCursors}
          cursorChannel={cursorChannel}
          stacked={stacked}
          showGrid={showGrid}
          smoothScroll={smoothScroll}
          highlightChannel={highlightChannel}
          limits={limitLines}
          onWindowChange={setWindowSeconds}
          onStats={setStats}
          onViewInfo={setViewInfo}
          onYStateChange={setManualYChannels}
        />

        <div className="scope-chart-footer">
          <span className="scope-gesture-hint"><MousePointer2 size={12} />{gestureHint}</span>
          <span className="scope-shortcut-hint">空格 暂停 · C 游标 · G 网格 · R 实时 · +/− 时基 · Shift+滚轮 纵轴</span>
        </div>
      </section>

      <aside className="panel glass-panel scope-side-panel">
        <div className="scope-mode-row">
          <div className="scope-segmented" role="group" aria-label="波形布局">
            <button
              className={stacked ? 'is-active' : ''}
              aria-pressed={stacked}
              onClick={() => setStacked(true)}
            >
              <Rows3 size={13} />分轨
            </button>
            <button
              className={!stacked ? 'is-active' : ''}
              aria-pressed={!stacked}
              onClick={() => setStacked(false)}
            >
              <Waves size={13} />叠加
            </button>
          </div>
        </div>
        <p className="scope-mode-hint">
          {stacked ? '分轨显示 · 各通道独立刻度' : '共享时间轴 · 纵轴独立缩放 · 悬停聚焦'}
        </p>

        <section className="scope-timebase-card" aria-label="时基选择">
          <div className="scope-timebase-head">
            <span>时基</span>
            <strong>{formatDuration(windowSeconds)} <small>/ 屏</small></strong>
          </div>
          <div className="scope-timebase-ruler" aria-hidden="true">
            {Array.from({ length: 45 }, (_, index) => (
              <i key={index} className={index % 4 === 0 ? 'is-major' : ''} />
            ))}
            <span className={`scope-timebase-needle needle-${activeTimeBaseIndex}`} />
          </div>
          <div className="scope-timebase-grid" role="group" aria-label="每屏时间范围">
            {TIME_BASES.map((seconds, index) => (
              <button
                key={seconds}
                className={`scope-timebase-button timebase-${index} ${index === activeTimeBaseIndex ? 'is-active' : ''}`}
                aria-pressed={index === activeTimeBaseIndex}
                title={`${formatDuration(seconds)} / 屏`}
                onClick={() => selectTimeBase(seconds)}
              >
                {formatTimeBaseButton(seconds)}
              </button>
            ))}
          </div>
        </section>

        <div className="scope-channel-section-head">
          <span>通道</span>
          <div>
            <button className="text-button scope-text-action" onClick={showAllChannels} disabled={allVisible}>全部显示</button>
            <button className="text-button scope-text-action" onClick={resetChannels} disabled={defaultChannels}>默认</button>
          </div>
        </div>

        <label className="scope-cursor-channel-field">
          <span>Y 游标通道</span>
          <Dropdown
            ariaLabel="Y 游标通道"
            value={visibleDefs.some((channel) => channel.key === cursorChannel) ? cursorChannel : visibleDefs[0]?.key ?? ''}
            options={visibleDefs.length > 0
              ? visibleDefs.map((channel) => ({ value: channel.key, label: channel.label, detail: channel.unit }))
              : [{ value: '', label: '无可见通道' }]}
            disabled={!showCursors || visibleDefs.length === 0}
            onChange={(value) => setCursorChannel(value as ScopeChannelKey)}
            size="compact"
          />
        </label>

        <section className="scope-statistics-section" aria-label="统计项目">
          <div className="scope-statistics-head">
            <span>统计项目</span>
            <small>未勾选不计算</small>
          </div>
          <div className="scope-statistics-options" role="group" aria-label="选择需要计算的统计值">
            {SCOPE_STATISTICS.map((statistic) => (
              <label
                key={statistic.key}
                className={`scope-statistic-option${enabledStatistics.includes(statistic.key) ? ' is-checked' : ''}`}
              >
                <input
                  type="checkbox"
                  checked={enabledStatistics.includes(statistic.key)}
                  onChange={() => toggleStatistic(statistic.key)}
                />
                <span>{statistic.label}</span>
              </label>
            ))}
          </div>
        </section>

        <div className="scope-channel-cards">
          {SCOPE_CHANNELS.map((channel) => {
            const visible = visibleChannels.includes(channel.key);
            const channelStats = stats[channel.key] ?? EMPTY_CHANNEL_STATS;
            return (
              <article
                key={channel.key}
                className={`scope-channel-card scope-tone-${channel.tone} ${visible ? 'is-visible' : 'is-hidden'}`}
                onMouseEnter={() => visible && setHighlightChannel(channel.key)}
                onMouseLeave={() => setHighlightChannel((current) => current === channel.key ? null : current)}
              >
                <div className="scope-channel-head">
                  <span className="scope-channel-swatch" />
                  <div className="scope-channel-name">
                    <strong>{channel.label}</strong>
                    <span>{channel.unit}</span>
                  </div>
                  {visible && manualYChannels.includes(channel.key) && (
                    <span className="scope-manual-chip" title="纵轴已手动缩放（Shift+双击该轨可恢复自动量程）">Y手动</span>
                  )}
                  <span className="scope-channel-latest">
                    {visible ? formatChannelValue(channel, channelStats.last) : '已隐藏'}
                  </span>
                  <button
                    className="scope-channel-toggle"
                    aria-pressed={visible}
                    aria-label={`${visible ? '隐藏' : '显示'}${channel.label}通道`}
                    title={`${visible ? '隐藏' : '显示'}${channel.label}通道`}
                    onClick={() => toggleChannel(channel.key)}
                  >
                    {visible ? <Eye size={14} /> : <EyeOff size={14} />}
                  </button>
                </div>
              </article>
            );
          })}
        </div>

        <section className="scope-capture-section">
          <div className="scope-capture-head">
            <span>录制与回放</span>
            <span className={`recording-indicator ${recording ? 'recording-on' : ''}`}><i />{recording ? '录制中' : '待机'}</span>
          </div>
          <button
            className={`button ${recording ? 'button-record-stop' : 'button-secondary'} scope-capture-button`}
            disabled={!context.canControl || busy}
            onClick={toggleRecording}
          >
            {recording ? <Square size={13} /> : <Disc3 size={13} />}
            {recording ? '停止录制' : '开始录制'}
          </button>
          <div className="scope-replay-row">
            <Dropdown
              ariaLabel="录制文件"
              value={replayFile}
              options={replayFiles.map((file) => ({
                value: file.fileName,
                label: file.fileName,
                detail: `${(file.sizeBytes / 1024).toFixed(1)} KB`,
              }))}
              onChange={setReplayFile}
              disabled={!filesReady || context.isPreview || replayFiles.length === 0 || busy}
              placeholder={replayFiles.length ? '选择录制文件' : '暂无录制文件'}
            />
            {isReplaying ? (
              <button
                className="button button-small button-secondary"
                disabled={busy}
                onClick={() => context.runAction('停止回放', () => window.pss.stopReplay())}
              >
                <Square size={13} />停止
              </button>
            ) : (
              <button
                className="button button-small button-secondary"
                disabled={!canReplay}
                onClick={() => canReplay && context.runAction('开始回放', () => window.pss.startReplay(replayFile))}
              >
                <CirclePlay size={13} />回放
              </button>
            )}
          </div>
          <p className="scope-capture-note">
            {context.isPreview ? '预览模式下仅录制本地仿真数据。' : '回放仅读取应用录制目录，不会控制设备输出。'}
          </p>
        </section>
      </aside>
    </div>
  );
}
