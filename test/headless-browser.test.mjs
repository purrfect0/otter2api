import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hasInstalledChromium, launchOtterBrowser } from '../src/browser.mjs';
import { createGateway } from '../src/gateway.mjs';
import { prepareExtension } from '../src/setup.mjs';

const execFileAsync = promisify(execFile);

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'otter-browser-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, 'manifest.json'), '{}');
  await writeFile(join(folder, 'pairing.js'), 'export const token = "local-test";');
  return { profileDir: join(folder, 'profile'), extensionDir: folder };
}

test('prepareExtension builds separate regular and headless extensions and preserves settings on upgrade', async t => {
  const root = await mkdtemp(join(tmpdir(), 'otter-setup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeDir = join(root, 'Папка теста', '.runtime');

  const regularDir = await prepareExtension({ headless: false, runtimeDir });
  const settingsPath = join(runtimeDir, 'settings.json');
  const firstSettings = await readFile(settingsPath, 'utf8');
  const headlessDir = await prepareExtension({ headless: true, runtimeDir });
  assert.equal(await readFile(settingsPath, 'utf8'), firstSettings);

  const regularPairing = await readFile(join(regularDir, 'pairing.js'), 'utf8');
  const headlessPairing = await readFile(join(headlessDir, 'pairing.js'), 'utf8');
  assert.match(regularPairing, /export const activateTabs = false;/);
  assert.match(headlessPairing, /export const activateTabs = true;/);

  const regularManifest = JSON.parse(await readFile(join(regularDir, 'manifest.json'), 'utf8'));
  const headlessManifest = JSON.parse(await readFile(join(headlessDir, 'manifest.json'), 'utf8'));
  assert.equal(regularManifest.key, headlessManifest.key);
  assert.match(regularManifest.version, /^0\.7\.2\.\d+$/);
  assert.equal(regularManifest.version_name, '0.7.2');
  assert.match(headlessManifest.version, /^0\.7\.2\.\d+$/);
  await prepareExtension({ headless: true, runtimeDir });
  const bumpedHeadlessManifest = JSON.parse(await readFile(join(headlessDir, 'manifest.json'), 'utf8'));
  assert.notEqual(bumpedHeadlessManifest.version, headlessManifest.version);
  assert.match(await readFile(join(regularDir, 'main-effort.js'), 'utf8'), /body\.reasoning_effort = 'max'/);
  assert.match(await readFile(join(headlessDir, 'main-effort.js'), 'utf8'), /body\.reasoning_effort = 'max'/);

  const isolatedRepo = join(root, 'repo');
  await cp(new URL('../src/', import.meta.url), join(isolatedRepo, 'src'), { recursive: true });
  await cp(new URL('../extension/', import.meta.url), join(isolatedRepo, 'extension'), { recursive: true });
  await symlink(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(isolatedRepo, 'node_modules'), 'junction');
  await execFileAsync(process.execPath, [join(isolatedRepo, 'src', 'setup.mjs'), '--headless']);
  const upgradedSettings = JSON.parse(await readFile(join(isolatedRepo, '.runtime', 'settings.json'), 'utf8'));
  upgradedSettings.port = 28901;
  await writeFile(join(isolatedRepo, '.runtime', 'settings.json'), `${JSON.stringify(upgradedSettings, null, 2)}\n`);
  await execFileAsync(process.execPath, [join(isolatedRepo, 'src', 'setup.mjs')]);
  const refreshedHeadless = await readFile(join(isolatedRepo, '.runtime', 'headless-extension', 'pairing.js'), 'utf8');
  assert.match(refreshedHeadless, /ws:\/\/127\.0\.0\.1:28901\/worker/);
  assert.match(refreshedHeadless, /export const activateTabs = true;/);
});

test('headless starts only the paired extension in the dedicated profile', async t => {
  const paths = await fixture(t);
  const swCache = join(paths.profileDir, 'Default', 'Service Worker', 'ScriptCache');
  const cookiesDir = join(paths.profileDir, 'Default', 'Network');
  await mkdir(swCache, { recursive: true });
  await mkdir(cookiesDir, { recursive: true });
  await writeFile(join(swCache, 'stale'), 'old');
  await writeFile(join(cookiesDir, 'Cookies'), 'keep');
  const context = {};
  const result = await launchOtterBrowser({
    ...paths,
    mode: 'headless',
    async launch(profile, options) {
      assert.equal(profile, paths.profileDir);
      assert.equal(options.channel, 'chromium');
      assert.equal(options.headless, true);
      assert.equal(options.acceptDownloads, false);
      assert.deepEqual(options.args, [
        '--disable-extensions-except=' + paths.extensionDir,
        '--load-extension=' + paths.extensionDir,
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ]);
      return context;
    },
  });
  assert.equal(result, context);
  await assert.rejects(access(join(paths.profileDir, 'Default', 'Service Worker')));
  assert.equal(await readFile(join(cookiesDir, 'Cookies'), 'utf8'), 'keep');
});

test('login uses the same profile, opens only Otter, and does not attach a second worker', async t => {
  const paths = await fixture(t);
  const visited = [];
  const context = {
    pages: () => [{ async goto(url) { visited.push(url); } }],
  };
  await launchOtterBrowser({
    ...paths,
    mode: 'login',
    async launch(profile, options) {
      assert.equal(profile, paths.profileDir);
      assert.equal(options.headless, false);
      assert.equal(options.args, undefined);
      return context;
    },
  });
  assert.deepEqual(visited, ['https://otter.ai/otter-chat']);
});

test('headless refuses to start without a built extension, with commas in path, or on a locked profile', async t => {
  const paths = await fixture(t);
  await assert.rejects(launchOtterBrowser({
    ...paths,
    mode: 'headless',
    extensionDir: join(paths.extensionDir, 'missing'),
    async launch() { assert.fail('Chromium started with a missing extension'); },
  }), /npm run setup/);

  await assert.rejects(launchOtterBrowser({
    ...paths,
    mode: 'headless',
    extensionDir: join(paths.extensionDir, 'with,comma'),
    async launch() { assert.fail('Chromium started with a comma in extension path'); },
  }), /cannot contain commas/);

  let transientAttempts = 0;
  const recovered = {};
  assert.equal(await launchOtterBrowser({
    ...paths,
    mode: 'headless',
    async launch() {
      if (++transientAttempts === 1) throw new Error('SingletonLock');
      return recovered;
    },
  }), recovered);
  assert.equal(transientAttempts, 2);

  await assert.rejects(launchOtterBrowser({
    ...paths,
    mode: 'headless',
    async launch() { throw new Error('Failed to create a ProcessSingleton for your profile directory (exitCode=21)'); },
  }), /already open/);
});

const chromiumInstalled = await hasInstalledChromium();

test('real headless Chromium pairs and creates active tabs with the extension', {
  skip: !chromiumInstalled,
  timeout: 35_000,
}, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'otter-headless-smoke-'));
  const runtimeDir = join(folder, '.runtime');
  const profileDir = join(folder, 'profile');
  await prepareExtension({ headless: true, runtimeDir });
  const settingsPath = join(runtimeDir, 'settings.json');
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));

  const gateway = createGateway({
    apiToken: settings.apiToken,
    workerToken: settings.workerToken,
    workerOrigin: settings.workerOrigin,
    jobsDir: join(runtimeDir, 'jobs'),
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    await gateway.close();
    await rm(folder, { recursive: true, force: true });
  });

  const { port } = await gateway.listen(0);
  settings.port = port;
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  const extensionDir = await prepareExtension({ headless: true, runtimeDir });

  browser = await launchOtterBrowser({ mode: 'headless', profileDir, extensionDir });
  const health = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { authorization: `Bearer ${settings.apiToken}` },
      signal: AbortSignal.timeout(2_000),
    });
    assert.ok(response.ok);
    return response.json();
  };

  const readyBy = Date.now() + 12_000;
  let state;
  while (true) {
    state = await health();
    if (state.browser_connected && state.browser_work_ready) break;
    assert.ok(Date.now() < readyBy, 'headless extension did not connect');
    await delay(150);
  }

  assert.match(await readFile(join(extensionDir, 'pairing.js'), 'utf8'), /export const activateTabs = true;/);
  const worker = browser.serviceWorkers().find(item => item.url() === `${settings.workerOrigin}/worker.js`);
  assert.ok(worker, 'paired worker must be loaded in this Chromium context');
  const opened = await worker.evaluate(async () => {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    const result = { id: tab.id, active: tab.active };
    await chrome.tabs.remove(tab.id);
    return result;
  });
  assert.ok(Number.isInteger(opened.id));
  assert.equal(opened.active, true);

  await browser.close();
  browser = undefined;
  const closedBy = Date.now() + 5_000;
  while ((await health()).browser_connected) {
    assert.ok(Date.now() < closedBy, 'gateway did not notice closed headless browser');
    await delay(100);
  }
});
