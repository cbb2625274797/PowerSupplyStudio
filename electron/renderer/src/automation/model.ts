import type { AutomationPrograms, AutomationStep, SequenceProgram, SweepProgram } from '@shared/pss';

export type Kind = keyof AutomationPrograms;
export const labels = { sequence: '序列', sweep: '扫描', timer: '定时' };
export const defaults: AutomationPrograms = {
  sequence: { loop: false, loopCount: 1, outputOffAtEnd: false, groups: [{ name: '分组', repeatCount: 1, steps: [] }] },
  sweep: { target: 'Voltage', start: 0, stop: 5, step: 0.5, dwellSeconds: 1, outputOffAtEnd: true },
  timer: { totalSeconds: 60, outputOffAtEnd: true },
};
export const example: SequenceProgram = {
  loop: false, loopCount: 1, outputOffAtEnd: true, groups: [
    { name: '启动阶段', repeatCount: 1, steps: [
      { name: '低压启动', voltage: 3.3, current: 0.5, output: true, dwellSeconds: 2 },
    ] },
    { name: '测试与关断', repeatCount: 1, steps: [
      { name: '额定测试点', voltage: 5, current: 1, output: null, dwellSeconds: 5 },
      { name: '关闭输出', voltage: null, current: null, output: false, dwellSeconds: 1 },
    ] },
  ],
};

// 编辑时保留原文（包括空白、负号和未输完的小数），不用上一次合法值替代。
let nextId = 0;
export function stepDraft(step?: AutomationStep) {
  return { id: ++nextId, name: step?.name ?? '步骤', voltage: String(step?.voltage ?? ''),
    current: String(step?.current ?? ''), output: step?.output ?? null, dwellSeconds: String(step?.dwellSeconds ?? 1) };
}
export function sequenceDraft(sequence: SequenceProgram) {
  return { ...sequence, loopCount: String(sequence.loopCount), groups: sequence.groups.map(group => ({
    id: ++nextId, name: group.name, repeatCount: String(group.repeatCount), steps: group.steps.map(stepDraft),
  })) };
}
export function drafts({ sequence, sweep, timer }: AutomationPrograms) {
  return { sequence: sequenceDraft(sequence), sweep: { ...sweep, start: String(sweep.start), stop: String(sweep.stop),
    step: String(sweep.step), dwellSeconds: String(sweep.dwellSeconds) }, timer: { ...timer, totalSeconds: String(timer.totalSeconds) } };
}
export type Drafts = ReturnType<typeof drafts>;
export type Group = Drafts['sequence']['groups'][number];
export type Step = Group['steps'][number];
export type Position = { group: number; step?: number };

// 目标位置为移动后的索引；将步骤放到组头即追加到该组（可为空组）。
export function move(groups: Group[], from: Position, to: Position) {
  const src = groups[from.group], dst = groups[to.group];
  if (!src || !dst) return groups;
  const next = groups.slice();
  if (from.step === undefined) {
    if (from.group === to.group) return groups;
    next.splice(from.group, 1);
    next.splice(to.group, 0, src);
  } else {
    const item = src.steps[from.step];
    const index = to.step ?? dst.steps.length;
    if (!item || index < 0 || index > dst.steps.length || (src === dst && from.step === Math.min(index, dst.steps.length - 1))) return groups;
    const steps = src.steps.slice();
    steps.splice(from.step, 1);
    const target = src === dst ? steps : dst.steps.slice();
    target.splice(index, 0, item);
    next[from.group] = { ...src, steps };
    next[to.group] = { ...dst, steps: target };
  }
  return next;
}
export function duplicate<T extends Group | Step>(items: T[], index: number) {
  const item = items[index];
  const copy = { ...item, id: ++nextId };
  if ('steps' in copy) copy.steps = copy.steps.map(s => ({ ...s, id: ++nextId }));
  return [...items.slice(0, index + 1), copy, ...items.slice(index + 1)];
}

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function fields(value: unknown, keys: string, label: string) {
  const expected = keys.split(' ');
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === expected.length
    && expected.every(key => Object.hasOwn(value, key)), `${label}字段缺失或含未知字段。`);
  return value as Record<string, unknown>;
}
export function validName(value: unknown, label: string) {
  check(typeof value === 'string' && value.trim() && value.length <= 64 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value),
    `${label}名称须为 1–64 个可见字符。`);
  return value;
}
function flag(value: unknown, label: string) {
  check(typeof value === 'boolean', `${label}必须为布尔值。`);
  return value;
}
export function sweepPoints({ start, stop, step }: Pick<SweepProgram, 'start' | 'stop' | 'step'>) {
  const delta = stop - start;
  if (Math.abs(delta) < 1e-12) return 1;
  check(Math.sign(delta) === Math.sign(step), '步长不能为零，方向须与起止方向一致。');
  const points = Math.floor(Math.abs(delta / step) + 1e-10) + 1;
  check(points <= 20000, '扫描最多 20000 点。');
  return points;
}
export function expanded(sequence: SequenceProgram) {
  return sequence.groups.reduce((n, g) => n + g.steps.length * g.repeatCount, 0) * (sequence.loop ? sequence.loopCount : 1);
}

// 文件、存储、宿主只接受真正的 JSON 数字。仅来自表单的文本可转为数值。
export function program<K extends Kind>(kind: K, value: unknown, editing = false): AutomationPrograms[K] {
  function number(raw: unknown, label: string, max: number, min = 0, integer = false) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    const valid = integer ? /^\d+$/.test(text) : /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text);
    const n = editing ? (valid ? Number(text) : NaN) : raw;
    check(typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n)),
      `${label}须为${min === -Infinity ? '有限数值' : `${min}–${max} 的${integer ? '整数' : '有限数值'}`}。`);
    return n;
  }
  function parse(): AutomationPrograms[Kind] {
    if (kind === 'timer') {
      const t = fields(value, 'totalSeconds outputOffAtEnd', '定时');
      const totalSeconds = number(t.totalSeconds, '定时秒数', 604800);
      check(totalSeconds > 0, '定时秒数必须大于 0。');
      return { totalSeconds, outputOffAtEnd: flag(t.outputOffAtEnd, '完成策略') };
    }
    if (kind === 'sweep') {
      const s = fields(value, 'target start stop step dwellSeconds outputOffAtEnd', '扫描');
      check(s.target === 'Voltage' || s.target === 'Current', '扫描目标无效。');
      const max = s.target === 'Voltage' ? 30 : 10;
      const sweep: SweepProgram = { target: s.target, start: number(s.start, '起始值', max), stop: number(s.stop, '终止值', max),
        step: number(s.step, '步长', Infinity, -Infinity), dwellSeconds: number(s.dwellSeconds, '停留秒数', 86400),
        outputOffAtEnd: flag(s.outputOffAtEnd, '完成策略') };
      sweepPoints(sweep);
      return sweep;
    }
    check(kind === 'sequence', '程序类型无效。');
    const p = fields(value, 'loop loopCount outputOffAtEnd groups', '序列');
    check(Array.isArray(p.groups) && p.groups.length <= 1000, '序列须为分组列表，最多 1000 组。');
    let count = 0;
    const id = editing ? 'id ' : '';
    const sequence = { loop: flag(p.loop, '组间循环'), loopCount: number(p.loopCount, '组间次数', 10000, 1, true),
      outputOffAtEnd: flag(p.outputOffAtEnd, '完成策略'), groups: p.groups.map((group, i) => {
        const prefix = `第 ${i + 1} 组`;
        const g = fields(group, id + 'name repeatCount steps', prefix);
        check(Array.isArray(g.steps), `${prefix}缺少步骤列表。`);
        count += g.steps.length;
        check(count <= 10000, '最多 10000 个原始步骤。');
        return { name: validName(g.name, prefix), repeatCount: number(g.repeatCount, `${prefix}循环次数`, 10000, 1, true),
          steps: g.steps.map((step, j) => {
            const where = `${prefix}第 ${j + 1} 步`;
            const s = fields(step, id + 'name voltage current output dwellSeconds', where);
            const optional = (v: unknown, label: string, max: number) => (editing ? typeof v === 'string' && !v.trim() : v === null)
              ? null : number(v, where + label, max);
            return { name: validName(s.name, where), voltage: optional(s.voltage, '电压 (V)', 30), current: optional(s.current, '电流 (A)', 10),
              output: s.output === null ? null : flag(s.output, where + '输出'), dwellSeconds: number(s.dwellSeconds, where + '停留秒数', 86400) };
          }) };
      }) };
    check(expanded(sequence) <= 1000000, '展开后最多 1000000 步。');
    return sequence;
  }
  return parse() as AutomationPrograms[K];
}
