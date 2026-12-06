import { once } from 'node:events';
import { access, open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { apiRequest, runtime } from './local.mjs';
import { prepareExtension } from './setup.mjs';

const CHAT = 'https://otter.ai/otter-chat';
const PROFILE_LOCK_PATTERN = /SingletonLock|profile.*in use|ProcessSingleton|exitCode=21/i;

export async function hasInstalledChromium(executablePath = () => chromium.executablePath()) {
  try {
    await access(executablePath());
    return true;
  } catch {
    return false;
  }
}

export async function launchOtterBrowser({
  mode,
  profileDir,
  extensionDir,
  launch = (profile, options) => chromium.launchPersistentContext(profile, options),
}) {
  if (mode !== 'login' && mode !== 'headless') {
    throw new Error('Use Start-Headless.cmd on Windows, or npm run browser -- login or npm run browser -- headless.');
  }
  const headless = mode === 'headless';
  const options = { channel: 'chromium', headless, acceptDownloads: false };
  if (headless) {
    if (extensionDir.includes(',')) {
      throw new Error('The Otter2API folder path cannot contain commas (,). Move Otter2API to a path without commas and retry.');
    }
    try {
      await Promise.all(['manifest.json', 'pairing.js'].map(file => access(join(extensionDir, file))));
    } catch {
      throw new Error('Run Install.cmd or npm run setup to build the Otter2API browser extension first.');
    }
    options.args = [
      '--disable-extensions-except=' + extensionDir,
      '--load-extension=' + extensionDir,
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ];
    let profileLocked = false;
    try {
      const handle = await open(join(profileDir, 'lockfile'), 'r+');
      await handle.close();
    } catch (error) {
      if (error?.code === 'EBUSY' || error?.code === 'EPERM') profileLocked = true;
    }
    if (!profileLocked) {
      await rm(join(profileDir, 'Default', 'Service Worker'), { recursive: true, force: true }).catch(() => {});
    }
  }

  let context;
  for (let attempt = 0; ; attempt++) {
    try {
      context = await launch(profileDir, options);
      break;
    } catch (error) {
      if (!PROFILE_LOCK_PATTERN.test(error?.message ?? '')) throw error;
      if (attempt >= 3) {
        throw new Error('The Otter2API browser profile is already open. Close the Otter login window or stop the running headless browser before retrying.');
      }
      await delay(500);
    }
  }

  if (!headless) {
    try {
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(CHAT, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      await context.close();
      throw error;
    }
  }
  return context;
}

async function main(mode, extra) {
  if (mode === '--check-chromium' && !extra) {
    process.exitCode = (await hasInstalledChromium()) ? 0 : 1;
    return;
  }
  if (extra || (mode !== 'login' && mode !== 'headless')) {
    throw new Error('Use Start-Headless.cmd on Windows, or npm run browser -- login or npm run browser -- headless.');
  }
  if (!(await hasInstalledChromium())) {
    throw new Error('Chromium for headless mode is not installed. Run Start-Headless.cmd on Windows, or npm exec -- playwright-core install chromium --no-shell --no-remove.');
  }

  let extensionDir;
  if (mode === 'headless') {
    const health = await apiRequest('/health', undefined, AbortSignal.timeout(5_000));
    if (health.browser_connected) {
      throw new Error('Another Otter2API worker is connected. Disable the extension in your regular browser or stop the other headless browser before starting headless mode.');
    }
    extensionDir = await prepareExtension({ headless: true });
  }

  const context = await launchOtterBrowser({
    mode,
    profileDir: fileURLToPath(new URL('otter-browser-profile/', runtime)),
    extensionDir,
  });
  const shutdown = () => {
    void context.close().catch(() => {});
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const closed = once(context, 'close');
  console.log(mode === 'login'
    ? 'Sign in to Otter in this window, confirm Otter Work opens, then close the window.'
    : 'Headless Chromium started. Keep this window open for Otter2API.');
  try {
    await closed;
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
