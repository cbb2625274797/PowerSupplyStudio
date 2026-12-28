import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Always build into a brand-new TEMP directory. Never accept an external DLL,
// or put test binaries in the source package, a real profile or the cargo target.
export function fakeSdk(fixture = 'ble') {
  assert.ok(['ble', 'sequence', 'usb'].includes(fixture));
  const usb = fixture === 'usb';
  assert.equal(process.platform, 'win32');
  const home = mkdtempSync(join(tmpdir(), 'pss-test-sdk-'));
  const opts = { cwd: home, windowsHide: true, timeout: 60000, encoding: 'utf8' };
  const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe');
  const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8'], opts).trim();
  assert.ok(vs);
  const { SystemRoot } = process.env;
  copyFileSync(new URL(usb ? './fake-usb-dp.cpp' : './fake-atk-dp.cpp', import.meta.url), join(home, 'fake.cpp'));
  execFileSync(join(SystemRoot, 'System32/cmd.exe'), ['/d', '/c',
    'call "%VC_SETUP%" >nul && cl /nologo /std:c++17 /MT /LD fake.cpp /Fe:AtkDpNative.dll'],
    { ...opts, windowsVerbatimArguments: true, stdio: 'inherit', env: { ...process.env, TEMP: home, TMP: home, CL: fixture === 'sequence' ? '/DPSS_SEQUENCE_FIXTURE' : '', _CL_: '',
      LINK: '', _LINK_: '', VC_SETUP: join(vs, 'VC/Auxiliary/Build/vcvars64.bat') } });

  // sdk.rs loads current_exe().with_file_name("AtkDpNative.dll"). Never run in target/.
  // --no-hardware would bypass discovery altogether. Only copy the executable, never its siblings.
  assert.deepEqual(readdirSync(home).filter(n => /\.dll$/i.test(n)), ['AtkDpNative.dll']);
  assert.ok(readFileSync(join(home, 'AtkDpNative.dll')).includes(usb ? 'pss-fake-usb-abi1-m5' : 'fake-abi-1'));
  assert.equal(readFileSync(join(home, 'AtkDpNative.dll')).includes('sequence-fixture-abi1'), fixture === 'sequence');
  return join(home, 'AtkDpNative.dll');
}

export function verifyHost(exe) {
  // Reject renamed DLLs, the Electron shell and non-Rust backends before spawning.
  const pe = readFileSync(exe);
  const offset = pe.readUInt32LE(0x3c);
  assert.ok(pe.readUInt16LE(0) === 0x5a4d && pe.readUInt32LE(offset) === 0x4550 &&
    pe.readUInt16LE(offset + 4) === 0x8664 && !(pe.readUInt16LE(offset + 22) & 0x2000) &&
    ['PSS_ELECTRON_TOOL_REPLY', 'AtkDpNative.dll', 'atk_dp_monitor_read'].every(s => pe.includes(s)),
    'Not a supported x64 Rust host');
}
