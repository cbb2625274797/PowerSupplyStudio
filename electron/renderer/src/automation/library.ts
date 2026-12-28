import type { AutomationPrograms, SequenceProgram } from '@shared/pss';
import { check, fields, labels, program, validName, type Kind } from './model';

const FILE_LIMIT = 8 * 1024 * 1024;
const STORAGE_KEY = ['pss', 'automation', 'library', 'v1'].join('.');
export interface Library {
  version: 1;
  last: Kind | null;
  saved: Partial<AutomationPrograms>;
  files: { name: string; sequence: SequenceProgram }[];
}
export const emptyLibrary: Library = { version: 1, last: null, saved: {}, files: [] };

// JSON.parse 会静默覆盖重复属性；在通过语法检查后逐对象检查键（含转义写法）。
function json(text: string) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('文件不是有效的 JSON。'); }
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/g)) {
    if (token === '{' || token === '[') {
      check(stack.length < 12, 'JSON 嵌套过深。');
      stack.push(new Set());
    } else if (token === '}' || token === ']') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack[stack.length - 1];
      check(!keys.has(key), 'JSON 含重复字段。');
      keys.add(key);
    }
  }
  return value;
}

// WPF 使用 PascalCase：无版本的 Steps，或 Version 2 的 Groups。仅在文件边界换名。
function convert(value: unknown, importing: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => convert(item, importing));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (importing) check(/^[A-Z]/.test(key), '序列文件含未知字段。');
    const first = importing ? key[0].toLowerCase() : key[0].toUpperCase();
    return [first + key.slice(1), convert(item, importing)];
  }));
}
// 仅在 WPF 文件边界补齐可空字段；保留未知键供 program() 严格校验。
function fileGroups(groups: unknown) {
  check(Array.isArray(groups), '序列须为分组列表。');
  for (const group of groups) {
    check(group && typeof group === 'object' && !Array.isArray(group) && Array.isArray(group.steps), '分组或步骤列表无效。');
    group.name ??= '分组';
    for (const step of group.steps) {
      check(step && typeof step === 'object' && !Array.isArray(step), '步骤须为对象。');
      step.name ??= '步骤';
      step.voltage ??= null;
      step.current ??= null;
      step.output ??= null;
    }
  }
  return groups;
}
export function importSequence(text: string) {
  check(text.length <= FILE_LIMIT, '序列文件过大。');
  const value = convert(json(text.replace(/^\uFEFF/, '')), true);
  check(value && typeof value === 'object' && !Array.isArray(value), '序列文件根节点必须为对象。');
  if (Object.hasOwn(value, 'version')) {
    const { version, ...sequence } = fields(value, 'version loop loopCount outputOffAtEnd groups', '版本 2 序列');
    check(version === 2, '仅支持版本 2 和无版本旧序列。');
    return program('sequence', { ...sequence, groups: fileGroups(sequence.groups) });
  }
  const { steps, ...rest } = fields(value, 'loop loopCount outputOffAtEnd steps', '旧版序列');
  return program('sequence', { ...rest, groups: fileGroups([{ repeatCount: 1, steps }]) });
}
export async function readSequence(file: File) {
  check(file.size <= FILE_LIMIT, '序列文件不能超过 8 MiB。');
  return importSequence(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
}
export function exportSequence(sequence: SequenceProgram) {
  return JSON.stringify(convert({ version: 2, ...program('sequence', sequence) }, false), null, 2);
}
export function download(sequence: SequenceProgram) {
  const url = URL.createObjectURL(new Blob([exportSequence(sequence)], { type: 'application/json' }));
  try {
    const link = document.createElement('a');
    link.download = 'sequence.json';
    link.href = url;
    link.click();
  } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

function isKind(key: unknown): key is Kind { return typeof key === 'string' && Object.hasOwn(labels, key); }
function validateLibrary(value: unknown): Library {
  const { version, last, saved, files } = fields(value, 'version last saved files', '程序库');
  check(version === 1 && saved && typeof saved === 'object' && !Array.isArray(saved), '无效的程序库。');
  check(last === null || isKind(last), '上次程序类型无效。');
  check(last === null ? !Object.keys(saved).length : Object.hasOwn(saved, last), '上次程序无效。');
  const programs = Object.fromEntries(Object.entries(saved).map(([k, v]) => {
    check(isKind(k), '程序类型无效。');
    return [k, program(k, v)];
  }));
  check(Array.isArray(files) && files.length <= 32, '本地序列库最多保存 32 份。');
  const names = new Set<string>();
  return { version, last, saved: programs, files: files.map(item => {
    const file = fields(item, 'name sequence', '本地文件');
    const name = validName(file.name, '本地文件').trim();
    check(!names.has(name), '本地文件重名。');
    names.add(name);
    return { name, sequence: program('sequence', file.sequence) };
  }) };
}
export function loadLibrary(storage: Pick<Storage, 'getItem'>): Library {
  const text = storage.getItem(STORAGE_KEY);
  if (text === null) return emptyLibrary;
  check(text.length <= 2400000, '本地程序库过大。');
  return validateLibrary(json(text));
}
export function saveLibrary(storage: Pick<Storage, 'setItem'>, next: Library) {
  const data = validateLibrary(next);
  const text = JSON.stringify(data);
  check(text.length <= 2400000, '程序库空间不足，请先导出并清理旧文件。');
  try { storage.setItem(STORAGE_KEY, text); } catch { throw new Error('无法写入本地存储，请检查可用空间或权限。'); }
  return data;
}
export function remember(lib: Library, kind: Kind, programs: AutomationPrograms, fileName?: string): Library {
  const saved = { ...lib.saved, [kind]: programs[kind] };
  if (fileName === undefined) return { ...lib, last: kind, saved };
  const name = validName(fileName, '本地文件').trim();
  const files = [{ name, sequence: programs.sequence }, ...lib.files.filter(file => file.name !== name)];
  return { ...lib, last: kind, saved, files };
}
