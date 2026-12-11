#!/usr/bin/env node
// Entry point: node src/index.js [--config path] [--driver fake|mixingstation] [--port n]
import { createServer } from 'node:http';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Updater, confirmUpdate, lastUpdate } from './updater.js';
import { advertTxt, localIPv4 } from './advert.js';
import { StatusReporter } from './statusReport.js';
import { attachWebSockets } from './wsServer.js';
import { Bridge } from './bridge.js';
import { Comms } from './comms.js';
import { DanteRouting, composePatch } from './danteRouting.js';
import { ComsLogEngine, FakeCommsEngine } from './commsEngine.js';
import { CommsRunner } from './commsRunner.js';
import { FakeDliveDriver } from './drivers/fakeDlive.js';
import { MixingStationDriver } from './drivers/mixingStation.js';

const args = parseArgs(process.argv.slice(2));
const config = args.config ? JSON.parse(await readFile(args.config, 'utf8')) : {};
const port = Number(args.port ?? config.port ?? 8790);
const driverName = args.driver ?? config.driver ?? 'mixingstation';
const rigName = config.rigName ?? 'Downbeat rig';
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const bridgeDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(await readFile(join(bridgeDir, 'package.json'), 'utf8'));
// Installed layout: ~/DownbeatMix/{mix-bridge, config.json, node}. Updates only run there.
const installDir = config.installDir ?? join(bridgeDir, '..');

const driver = driverName === 'fake' ? new FakeDliveDriver({ name: `${rigName} (fake dLive)` }) : new MixingStationDriver(config.mixingStation ?? {});
driver.on('error', (e) => log(`driver error: ${e.message}`));
driver.on('info', (e) => log(`driver: ${e.message}`));

const logDir = config.logDir ?? join(process.cwd(), 'logs');
await mkdir(logDir, { recursive: true });
const auditFile = join(logDir, 'mix-changes.jsonl');

const bridge = new Bridge(driver, {
  rigName,
  version,
  sharedToken: config.sharedToken ?? null,
  allowedBuses: config.allowedBuses ?? null,
  maxWritesPerSecond: config.maxWritesPerSecond ?? 400,
  meterIntervalMs: config.meterIntervalMs ?? 100,
  log,
  onAudit: (entry) => appendFile(auditFile, JSON.stringify(entry) + '\n').catch(() => {}),
  // Comms follows the console's names; a problem there must never disturb Mix.
  onConsoleLayout: () => {
    try {
      comms?.consoleChanged();
    } catch (err) {
      log(`comms: ${err.message}`);
    }
  },
});

// Rig status check-in (set up with the updater below).
let reporter = null;

// Comms: talkback channels written out live (PROTOCOL.md → Comms). The words come from
// Coms Log running on this Mac; without it Comms answers and says the engine is missing.
const commsConfig = config.comms ?? {};
// On an installed rig the bridge also installs and runs the engine (commsRunner.js).
const commsRunner =
  commsConfig.enabled !== false && driverName !== 'fake' && args.config && commsConfig.installEngine !== false
    ? new CommsRunner({ installDir, engineUrl: commsConfig.engineUrl, log })
    : null;
// Which of this Mac's Dante receive channels each console channel lands on (Dante Controller
// may move them, as on dLive Green). Read only; without it Comms assumes receive N = transmit N.
const danteRouting =
  commsConfig.enabled !== false && driverName !== 'fake' && process.platform === 'darwin' && commsConfig.danteRouting !== false
    ? new DanteRouting({ log })
    : null;
const comms =
  commsConfig.enabled === false
    ? null
    : new Comms(driverName === 'fake' ? new FakeCommsEngine() : new ComsLogEngine({ url: commsConfig.engineUrl, device: commsConfig.device, gateDb: commsConfig.gateDb, model: commsConfig.model, absentMessage: () => commsRunner?.absentMessage() ?? null, log }), {
        rigName,
        version,
        sharedToken: config.sharedToken ?? null,
        consoleInputs: () => bridge.consoleInputs(),
        dantePatch: () => composePatch(bridge.dantePatch(), danteRouting?.routing()?.txToRx ?? null),
        // A Wing (Pink) has no Dante, so there is no Dante routing to read or warn about.
        routingNote: () => (danteRouting && bridge.state?.model !== 'wing' && !danteRouting.routing() && danteRouting.status().message ? `Could not read this Mac’s Dante routing (${danteRouting.status().message}), so input N is assumed to arrive on Dante N` : null),
        maxInput: commsConfig.maxInput,
        maxChannels: commsConfig.maxChannels,
        engineVersion: () => commsRunner?.status().version ?? null,
        onChange: () => reporter?.changed(),
        // Next to config.json on a rig, so the choice survives bridge updates.
        storeFile: args.config ? join(dirname(args.config), 'comms.json') : null,
        log,
      });

const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...bridge.health(), comms: comms ? { ...comms.health(), runner: commsRunner?.status() ?? null, danteRouting: danteRouting?.status() ?? null } : null }));
  }
  if (comms?.handleHttp(req, res)) return;
  res.writeHead(404).end();
});
attachWebSockets(server, {
  '/v1/mix': (conn) => bridge.addConnection(conn),
  ...(comms ? { '/v1/comms': (conn) => comms.addConnection(conn) } : {}),
});

bridge.start();
await comms?.start();
if (danteRouting && comms) {
  danteRouting.on('change', () => {
    try {
      comms.consoleChanged();
    } catch (err) {
      log(`comms: ${err.message}`);
    }
  });
  danteRouting.start().catch((err) => log(`dante: ${err.message}`));
}
commsRunner?.start();
await driver.connect();
server.listen(port, '0.0.0.0', () => log(`mix bridge ${version} for ${rigName} on :${port} (driver: ${driverName})`));

// Self-update from GitHub when the rig has internet (warehouse), never while phones use it.
let updater = null;
if (args.config && config.update?.enabled !== false) {
  // Rig status check-in after every update check (no secret; see statusReport.js).
  reporter = new StatusReporter({
    rigName, version, log, config: config.status ?? {},
    health: () => ({ ...bridge.health(), comms: comms ? comms.summary() : { state: 'off' } }),
  });
  if (!reporter.enabled) log('rig status check-in off (status.url is null in config.json)');
  updater = new Updater({
    currentVersion: version,
    installDir,
    config: config.update ?? {},
    isIdle: () => bridge.isIdle(config.update?.idleMs ?? 10 * 60 * 1000) && (comms?.isIdle(config.update?.idleMs ?? 10 * 60 * 1000) ?? true),
    log,
    // Stop the announcement before the launcher starts the new version, or it outlives this process.
    exit: (code) => {
      advert?.kill();
      process.exit(code);
    },
    onChecked: async (result) => reporter.report(result, await lastUpdate(installDir)),
  });
  updater.start();
}
// A version that stays up for two minutes is good; the launcher stops watching it.
setTimeout(() => confirmUpdate(installDir), 2 * 60 * 1000).unref();

// Let phones find the bridge on the rig Wi-Fi without typing an IP (macOS has dns-sd built in).
// The announcement lists this Mac's IPv4 addresses (addrs=…), so a phone that hears several
// rigs (the office, where every rack is on the office network) picks the one on its own Wi-Fi.
// Addresses can change (DHCP, a cable moved), so the announcement is renewed when they do.
let advert = null;
let advertAddrs = '';
function advertise() {
  const addrs = localIPv4(networkInterfaces()).join(',');
  if (advert && addrs === advertAddrs) return;
  advert?.kill();
  advertAddrs = addrs;
  advert = spawn('dns-sd', ['-R', `Downbeat Mix ${rigName}`, '_downbeatmix._tcp', 'local', String(port), ...advertTxt(rigName, addrs)], { stdio: 'ignore' });
  advert.on('error', () => log('bonjour advertisement unavailable'));
  log(`bonjour: announcing ${rigName} at ${addrs || 'no IPv4 address'}`);
}
if (process.platform === 'darwin' && config.bonjour !== false) {
  advertise();
  setInterval(advertise, 30 * 1000).unref();
}

const shutdown = async () => {
  log('shutting down');
  advert?.kill();
  updater?.stop();
  bridge.stop();
  comms?.stop();
  danteRouting?.stop();
  commsRunner?.stop();
  await driver.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) out[list[i].slice(2)] = list[i + 1]?.startsWith('--') ? true : list[++i];
  }
  return out;
}
