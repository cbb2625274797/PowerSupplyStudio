import { isDeepStrictEqual } from 'node:util';
import type { Dp200Api, Dp200Group, Dp200PresetsSnapshot, Dp200Settings } from './shared/pss';

type Request = (path: string, method: 'GET' | 'PUT', body?: unknown) => Promise<unknown>;
type Presets = Pick<Dp200PresetsSnapshot, 'activeIndex' | 'groups'>;
type GroupPatch = Partial<Omit<Dp200Group, 'index'>>;
type Fields = Record<string, unknown>;

// Only local, fixed messages may cross IPC. Never forward HTTP text, URLs or exceptions.
export class Dp200Error extends Error {}

export function dp200HostError(code: unknown): Dp200Error {
  switch (code) {
    case 'stale_revision': return new Dp200Error('设备配置版本已失效，请重新读取。');
    case 'stale_session': case 'no_device': return new Dp200Error('设备已断开或会话已切换，请重新读取。');
    case 'not_controllable': case 'no_live_telemetry': return new Dp200Error('请确认 DP200 已连接并正在采集。');
    case 'output_active': return new Dp200Error('此项更改要求设备输出已关闭。');
    case 'fault_latched': return new Dp200Error('设备处于故障保护状态，无法修改。');
    case 'preset_not_inactive': return new Dp200Error('只能修改已确认非活动组的设定电压和电流。');
    case 'busy': case 'too_many_requests': return new Dp200Error('设备事务繁忙，请稍后重新读取。');
    case 'invalid_request': return new Dp200Error('设备拒绝了请求，请核对参数和当前配置。');
    default: return new Dp200Error('宿主未确认设备操作，请核对设备状态。');
  }
}

const hexId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/i.test(v);
const integer = (min: number, max: number) => (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && !Object.is(v, -0) && v >= min && v <= max;
const boolean = (v: unknown) => typeof v === 'boolean';
const groupIndex = integer(0, 9);
type Rules<T> = { [K in keyof T]: (value: unknown) => boolean };
const settingsRules: Rules<Dp200Settings> = {
  overpowerDeciwatts: integer(100, 2150), overheatCelsius: integer(50, 80), reverseProtectionEnabled: boolean,
  backlightLevel: integer(2, 20), screenOffLevel: integer(0, 6), volumeLevel: integer(0, 3),
  autoOutputEnabled: boolean, panelLocked: boolean,
};
const presetRules: Rules<Omit<Dp200Group, 'index'>> = {
  setMillivolts: integer(0, 30000), setMilliamps: integer(0, 10000),
  ovpMillivolts: integer(0, 30000), ocpMilliamps: integer(0, 10000),
};
// Existing OVP may be above the edit limit; never clamp it when editing a different field.
const groupRules: Rules<Dp200Group> = { ...presetRules, index: groupIndex, ovpMillivolts: integer(0, 30500) };

function plain(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function validFields(value: unknown, rules: Rules<Fields>, partial = false): boolean {
  if (!plain(value)) return false;
  const keys = Object.keys(value);
  return (partial ? keys.length > 0 : keys.length === Object.keys(rules).length)
    && keys.every(key => Object.hasOwn(rules, key) && rules[key](value[key]));
}

function response(value: unknown, keys: string[]): Fields {
  if (!plain(value) || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key)))
    throw new Dp200Error('DP200 回应字段不完整或含有未知字段。');
  return value;
}

function settingsData(raw: Fields): { settings: Dp200Settings } {
  if (!validFields(raw.settings, settingsRules)) throw new Dp200Error('设备设置回读不完整或数值无效。');
  return { settings: raw.settings as Dp200Settings };
}

function presetsData(raw: Fields): Presets {
  const { activeIndex, groups } = raw;
  if ((activeIndex !== null && !groupIndex(activeIndex)) || !Array.isArray(groups) || groups.length !== 10
    || !groups.every(group => validFields(group, groupRules)) || new Set(groups.map(group => group.index)).size !== 10)
    throw new Dp200Error('设备预设组回读不完整或数值无效。');
  return { activeIndex, groups: [...groups].sort((a, b) => a.index - b.index) };
}

function checkLive(state: unknown, sessionId: string): void {
  // BLE may report canControl=false, and automation does not disable dedicated transactions.
  if (!plain(state) || state.sessionId !== sessionId || state.sourceKind !== 'hardware' || state.model !== 'DP200'
    || state.controlSurface !== 'dp200-dedicated-edit' || state.isConnected !== true || state.hasTelemetry !== true
    || state.isSimulated !== false || state.isReplaying !== false || typeof state.canControl !== 'boolean'
    || !Number.isFinite(state.sampleRateHz)) throw new Dp200Error('请确认当前会话为已连接且正在采集的 DP200 实机。');
}

type Edit<T> = {
  revision: string;
  change: { patch: Partial<Dp200Settings> } | { index: number; patch: GroupPatch };
  apply: (before: T) => T;
};

// A GET replaces only this resource's revision. Never GET a new baseline to make a stale write pass.
class Resource<T extends object> {
  private baseline?: { sessionId: string; revision: string; data: T };
  private pending = false;

  constructor(private request: Request, private path: string, private fields: string[], private decode: (raw: Fields) => T) {}

  async run(sessionId: string, edit?: Edit<T>) {
    if (!hexId(sessionId)) throw new Dp200Error('设备会话无效，请重新连接并读取。');
    if (this.pending) throw dp200HostError('busy');
    const previous = this.baseline;
    let target: T | undefined;
    if (edit) {
      if (!hexId(edit.revision) || previous?.sessionId !== sessionId || previous.revision !== edit.revision)
        throw dp200HostError('stale_revision');
      target = edit.apply(previous.data);
      if (isDeepStrictEqual(target, previous.data)) throw new Dp200Error('设备配置没有变化，未写入。');
    }

    this.pending = true;
    this.baseline = undefined;
    let attempted = false;
    try {
      checkLive(await this.request('/api/v1/state', 'GET'), sessionId);
      if (edit) {
        attempted = true;
        const result = response(await this.request(this.path, 'PUT', {
          expectedSessionId: sessionId, expectedRevision: edit.revision, ...edit.change,
        }), ['operationId', 'sessionId', 'outcome', 'state', ...this.fields]);
        if (typeof result.operationId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(result.operationId)
          || result.sessionId !== sessionId || result.outcome !== 'confirmed') throw dp200HostError('operation_unconfirmed');
        checkLive(result.state, sessionId);
        if (!isDeepStrictEqual(this.decode(result), target)) throw new Dp200Error('设备写入回执与预期配置不符。');
      }

      // PUT returns an operation, not a revision. Only an independently matching GET can seed the next edit.
      const raw = response(await this.request(`${this.path}?expectedSessionId=${sessionId}`, 'GET'),
        ['sessionId', 'revision', ...this.fields]);
      if (raw.sessionId !== sessionId || !hexId(raw.revision) || raw.revision === previous?.revision)
        throw new Dp200Error('设备回读会话或版本无效。');
      const data = this.decode(raw);
      if (target && !isDeepStrictEqual(data, target)) throw new Dp200Error('设备回读与预期配置不符。');
      this.baseline = { sessionId, revision: raw.revision, data };
      return { sessionId, revision: raw.revision, ...structuredClone(data) };
    } catch (error) {
      const detail = error instanceof Dp200Error ? error.message : '设备通信失败，请检查宿主和连接。';
      throw new Dp200Error(attempted ? `${detail}写入结果未确认，请核对设备并重新读取。未自动重试。` : detail);
    } finally {
      this.pending = false;
    }
  }
}

export function createDp200Bridge(request: Request): Dp200Api {
  const settings = new Resource(request, '/api/v1/dp200/settings', ['settings'], settingsData);
  const presets = new Resource(request, '/api/v1/dp200/presets', ['activeIndex', 'groups'], presetsData);
  return {
    readDp200Settings: sessionId => settings.run(sessionId),
    readDp200Presets: sessionId => presets.run(sessionId),
    async saveDp200Settings(sessionId, revision, patch) {
      if (!validFields(patch, settingsRules, true)) throw new Dp200Error('请提供有效的设备设置更改，检查字段、类型和范围。');
      if (Object.keys(patch).length !== 1 && ('autoOutputEnabled' in patch || 'panelLocked' in patch))
        throw new Dp200Error('开机自动输出和面板锁必须分别单独保存。');
      const change = { patch: { ...patch } };
      return settings.run(sessionId, { revision, change, apply: before => ({ settings: { ...before.settings, ...change.patch } }) });
    },
    async saveDp200Preset(sessionId, revision, index, patch) {
      if (!groupIndex(index) || !validFields(patch, presetRules, true))
        throw new Dp200Error('请提供有效的预设组更改，检查组号、字段和毫伏/毫安整数范围。');
      const change = { index, patch: { ...patch } };
      return presets.run(sessionId, { revision, change, apply: ({ activeIndex, groups }) => {
        if (('setMillivolts' in change.patch || 'setMilliamps' in change.patch) && (activeIndex === null || activeIndex === index))
          throw dp200HostError('preset_not_inactive');
        return { activeIndex, groups: groups.map(group => group.index === index ? { ...group, ...change.patch } : group) };
      } });
    },
  };
}
