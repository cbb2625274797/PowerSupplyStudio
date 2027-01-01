import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const pkg = JSON.parse(source('package.json'));

test('VoltHelm is the public Windows brand; upgrade identity remains stable', () => {
  assert.equal(pkg.build.productName, 'VoltHelm');
  assert.equal(pkg.build.appId, 'studio.powersupply.desktop');
  assert.equal(pkg.name, 'power-supply-studio-electron');
  assert.equal(pkg.build.nsis.shortcutName, '伏序 VoltHelm');
  assert.equal(pkg.build.nsis.uninstallDisplayName, '伏序 VoltHelm');
  assert.equal(pkg.build.win.artifactName, 'VoltHelm-${version}-Rust-${arch}.${ext}');
  assert.equal(pkg.build.nsis.artifactName, 'VoltHelm-${version}-Rust-${arch}-Setup.${ext}');
});

test('main, diagnostics and renderer use one brand without legacy display text', () => {
  for (const file of ['main.ts', 'renderer/index.html', 'renderer/diagnostics.html', 'src/agentAccess.ts']) {
    assert.ok(source(file).includes('伏序 VoltHelm'), file);
    assert.doesNotMatch(source(file), /Power Supply Studio/, file);
  }
  const app = source('renderer/src/App.tsx');
  assert.ok(app.includes('<strong>伏序</strong><span>VoltHelm <i>DP200</i></span>'));
  assert.ok(!app.includes('<strong>电源</strong><span>工作室'));
  const dashboard = source('renderer/src/pages/Dashboard.tsx');
  assert.ok(!dashboard.includes('电源工作室'));
  assert.ok(dashboard.includes('伏序 VoltHelm <b>·</b> DP200 上位机'));
});

test('rebranding explicitly keeps the current profile and local protocol', () => {
  const main = source('main.ts');
  const capture = main.indexOf("const userData = app.getPath('userData');");
  const rename = main.indexOf("app.setName('VoltHelm');");
  const restore = main.indexOf("app.setPath('userData', userData);");
  assert.ok(capture >= 0 && rename > capture && restore > rename);
  assert.ok(main.includes("app.setAppUserModelId('studio.powersupply.desktop')"));
  assert.ok(main.includes("const APP_SCHEME = 'pss'"));
  assert.ok(main.includes("'backend', 'PowerSupplyStudio.exe'"));
});

test('packaged application checks launch the renamed shell, not a stale executable', () => {
  for (const file of ['rust-electron.check.mjs', 'rust-navigation.check.mjs', 'rust-release.check.mjs', 'rust-wave-ui.bench.mjs']) {
    const code = source('tests/' + file);
    assert.ok(code.includes('VoltHelm.exe'), file);
    assert.ok(!code.includes('Power Supply Studio.exe'), file);
  }
});
