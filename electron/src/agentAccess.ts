import { readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import type { AgentCopyStatus } from './shared/pss';

// Main process only. Neither the renderer nor the prompt builder needs credentials.
export function makeAgentPrompt(executable: string, instanceId: string, apiVersion: string): string {
  if (!/^[a-f0-9]{32}$/.test(instanceId) || !/^\d+\.\d+\.\d+$/.test(apiVersion))
    throw new Error('Invalid host metadata');
  const folder = path.join(path.dirname(executable), 'skills', 'dp200-studio');
  if (!path.isAbsolute(folder) || /[\r\n"]/.test(folder)) throw new Error('Invalid skill path');
  const entry = readFileSync(path.join(folder, 'SKILL.md'), 'utf8');
  const guide = readFileSync(path.join(folder, 'references', 'guide.md'), 'utf8');
  const client = lstatSync(path.join(folder, 'bin', 'dp200.exe'));
  if (!/^name: dp200-studio\r?$/m.test(entry) || !entry.includes('references/guide.md')
    || guide.split(/\r?\n/, 1)[0] !== `# DP200 Studio · Electron 本机 API ${apiVersion}`
    || !client.isFile() || client.size < 1024)
    throw new Error('Incompatible skill');

  return [
    `请接入这台 Windows 电脑上的 Power Supply Studio（Electron，DP200，API ${apiVersion}），本次只读检查，不扫描、不连接、不改变输出或设置。`,
    `随包 Skill 目录："${folder}"。先读此处的 SKILL.md 和 references/guide.md。若支持用户级本地安装且尚未安装，仅安装此 SKILL.md 到 dp200-studio 目录；不要覆盖已有版本或联网下载。始终使用本次随包指南和客户端。`,
    String.raw`在上述目录用 PowerShell 运行：& .\bin\dp200.exe --instance ${instanceId} inspect`,
    '客户端自动核验本机实例。不要更换目标、使用代理或跟随重定向。只使用安全注入的 DP200_API_TOKEN 或由我在本机终端隐藏输入。不要读取剪贴板、在聊天中索取令牌或把令牌放入命令、文件和日志。无法访问本机、安全认证或核对版本时说明原因并停止。',
    '报告 API 版本、数据来源、连接、遥测与输出状态。未知不等于已关断，隐藏设备地址。后续写入仅限我明确要求的操作，按 Skill 做新鲜预检、--write、独立幂等键与回读；未确认不重试。',
  ].join('\r\n');
}

export function copyText(clipboard: { writeText(text: string): void; readText(): string }, text: string): AgentCopyStatus {
  try {
    clipboard.writeText(text);
    // A busy Windows clipboard can silently leave the previous content in place.
    return clipboard.readText() === text ? 'copied' : 'clipboard-error';
  } catch {
    return 'clipboard-error';
  }
}
