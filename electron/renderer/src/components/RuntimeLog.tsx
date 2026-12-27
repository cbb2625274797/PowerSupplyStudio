import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Database, Download } from 'lucide-react';
import type { LogEntry } from '@shared/pss';
import type { PageContext } from '../pageTypes';
import { Dropdown } from './Dropdown';
import { ToolButton } from './SessionTools';

const labels = { info: '信息', warning: '警告', error: '错误' };
const options = [{ value: 'all', label: '全部级别' }, { value: 'issues', label: '警告和错误' },
  ...Object.entries(labels).map(([value, label]) => ({ value, label }))];
const pageSize = 50;
const clock = new Intl.DateTimeFormat('zh-CN', {
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});

function localTime(ms: number) {
  const date = new Date(ms);
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  return day + ' ' + clock.format(date);
}

// Export only the already-sanitized, filtered Rust rows. No diagnostic dump,
// credentials, clipboard access or renderer-provided filesystem path.
function download(rows: LogEntry[]) {
  const text = rows.map(row => [localTime(row.timestamp), labels[row.level], row.message].join('\t')).join('\r\n');
  const blob = new Blob(['\uFEFF时间（本机）\t级别\t消息\r\n', text, '\r\n'], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'DP200-log-' + localTime(Date.now()).replace(/[:. ]/g, '-') + '.txt';
    link.click();
  } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

export function RuntimeLog({ context }: { context: PageContext }) {
  const state = context.snapshot.state;
  const extended = state?.logHistory === true;
  const available = context.hostAvailable && !context.isPreview;
  const busy = !!context.busyAction || context.loading;
  const [rows, setRows] = useState<LogEntry[]>([]);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  const [level, setLevel] = useState('all');
  const [anchor, setAnchor] = useState<string>();
  const table = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  // Do not put log reads on the initial-load or waveform critical path.
  useEffect(() => {
    if (!available) { setRows([]); setFailed(false); setAnchor(undefined); return; }
    if (busy) return;
    let active = true;
    let cursor = '';
    let timer: number | undefined;
    async function poll() {
      try {
        if (extended) {
          const next = await window.pss.getLogs(cursor);
          if (!active) return;
          if (next) {
            cursor = next.entries.at(-1)?.id ?? '';
            setRows(current => next.append ? current.concat(next.entries).slice(-1000) : next.entries);
          }
        } else {
          const next = await window.pss.getLogs();
          if (!active) return;
          setRows(next);
        }
        setFailed(false);
      } catch { if (active) setFailed(true); }
      finally { if (active) timer = window.setTimeout(poll, 1000); }
    }
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [available, busy, extended]);

  const matches = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return rows.filter(row => (level === 'all' || row.level === level || (level === 'issues' && row.level !== 'info'))
      && row.message.toLowerCase().includes(query));
  }, [rows, filter, level]);
  // Anchor older pages by row ID so new events don't move a page being read.
  const pinned = anchor ? matches.findIndex(row => row.id === anchor) + 1 : 0;
  const end = pinned || matches.length;
  const start = Math.max(0, end - pageSize);
  const last = matches[end - 1]?.id;
  const latest = () => {
    follow.current = true;
    setAnchor(undefined);
    if (table.current) table.current.scrollTop = table.current.scrollHeight;
  };
  useLayoutEffect(() => {
    const node = table.current;
    // If rollover or a host restart evicted the anchored page, resume at the tail.
    if (anchor && !pinned) { follow.current = true; setAnchor(undefined); }
    if (node && follow.current) node.scrollTop = node.scrollHeight;
  }, [anchor, pinned, last, filter, level]);

  return <section className="panel logs-panel">
    <div className="panel-heading">
      <div className="section-title-row"><div className="section-title-icon"><Database size={15} /></div>
        <div><h2>事件日志</h2><span>最近 {extended ? 1000 : 200} 条 · 匹配 {matches.length} 条</span></div>
      </div>
      <div className="log-heading-actions">
        {extended && <button className="button button-secondary button-small" title="导出所有匹配的脱敏日志，不限当前页"
          disabled={!available || !matches.length || busy || failed} onClick={() => {
            try { download(matches); } catch { context.notify('无法导出日志。'); }
          }}><Download size={14} />导出匹配日志</button>}
        {state?.rustTools ? <button className="button button-secondary button-small" disabled={!available || busy || !rows.length}
          onClick={() => context.runAction('清空日志', async () => {
            const result = await window.pss.clearHostLogs();
            if (result.ok) { setRows([]); latest(); }
            return result;
          })}>清空日志</button> : <ToolButton context={context} tool="log">完整日志与清空</ToolButton>}
      </div>
    </div>
    <div className="log-filters">
      <input type="search" aria-label="筛选日志" placeholder="搜索日志消息" value={filter}
        onChange={event => { setFilter(event.target.value); latest(); }} />
      <Dropdown ariaLabel="日志级别" value={level} onChange={v => { setLevel(v); latest(); }} options={options} />
      {(matches.length > pageSize || !!pinned) && <nav className="log-pager" aria-label="日志分页">
        <span>{start + 1}–{end} / {matches.length}</span>
        <button className="button button-quiet button-small" disabled={!start} onClick={() => setAnchor(matches[start - 1].id)}>较早</button>
        <button className="button button-quiet button-small" disabled={end === matches.length}
          onClick={() => end + pageSize >= matches.length ? latest() : setAnchor(matches[end + pageSize - 1].id)}>较新</button>
        <button className="button button-quiet button-small" onClick={latest}>最新</button>
      </nav>}
    </div>
    {failed && <p role="status" className="log-stale">日志更新失败，当前内容可能已过期。</p>}
    {matches.length ? <div className="log-table" ref={table} tabIndex={0} role="region" aria-label="日志内容"
      onScroll={e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
        // On a full page, keeping scrollTop alone would still discard the top
        // row on every append. Pin the visible slice until the user catches up.
        if (!follow.current && !anchor && extended) setAnchor(last);
        else if (follow.current && anchor && end === matches.length) setAnchor(undefined);
      }}>
      <div className="log-table-head"><span>时间</span><span>级别</span><span>消息</span></div>
      {matches.slice(start, end).map(log => <div className="log-table-row" key={log.id}>
        <span title={localTime(log.timestamp)}>{clock.format(log.timestamp)}</span>
        <span className={'log-level log-' + log.level}>{labels[log.level]}</span><span>{log.message}</span>
      </div>)}
    </div> : <div className="empty-state"><Database size={20} /><strong>{rows.length ? '没有匹配的事件' : '暂无事件'}</strong></div>}
  </section>;
}
