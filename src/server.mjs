import { createGateway } from './gateway.mjs';
import { loadSettings, runtime } from './local.mjs';
import { fileURLToPath } from 'node:url';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const logDir = fileURLToPath(new URL('logs/', runtime));
await mkdir(logDir, { recursive: true }).catch(() => {});
const logFile = join(logDir, 'server.log');

function log(level, message, ...args) {
  const timestamp = new Date().toISOString();
  const formattedArgs = args.map(a => typeof a === 'object' && a !== null ? (a.stack || a.message || JSON.stringify(a)) : String(a)).join(' ');
  const line = `[${timestamp}] [${level}] ${message} ${formattedArgs}`.trim();
  console.log(line);
  appendFile(logFile, line + '\n').catch(() => {});
}

process.on('uncaughtException', (err) => {
  log('ERROR', 'Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  log('ERROR', 'Unhandled Rejection at:', promise, 'reason:', reason);
});

try {
  const settings = await loadSettings();
  // PORT lets a second copy run side by side (for example a staging check) without editing settings.
  const port = process.env.PORT ? Number(process.env.PORT) : settings.port;
  const gateway = createGateway({
    ...settings,
    jobsDir: fileURLToPath(new URL('jobs/', runtime)),
    onJobError: () => log('ERROR', 'Background job storage could not be read or written. Check .runtime/jobs.'),
    onLog: (level, message) => log(level, message),
  });
  const address = await gateway.listen(port);
  log('INFO', `Otter2API listening at http://${address.address}:${address.port}`);
  async function stop() {
    log('INFO', 'Shutting down gracefully...');
    await gateway.close();
    process.exit(0);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  log('ERROR', error.message);
  process.exitCode = 1;
}
