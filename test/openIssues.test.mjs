import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter, once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';

import { BambuCameraAccessory } from '../dist/cameraAccessory.js';
import { BambuPlatform } from '../dist/platform.js';

const basePrinter = {
  name: 'Test Printer', model: 'X1 Carbon', ipAddress: '192.0.2.1', serialNumber: '01s00c123456789', lanAccessCode: 'testcode',
};

function createPlatform(printer = {}) {
  const logs = { info: [], warn: [], error: [], debug: [] };
  const log = Object.fromEntries(Object.keys(logs).map(level => [level, message => logs[level].push(message)]));
  const platform = Object.assign(Object.create(BambuPlatform.prototype), {
    configTyped: { printers: [{ ...basePrinter, ...printer }] },
    printers: new Map(),
    accessoryHandlers: new Map(),
    log,
    api: {
      hap: {
        H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
        H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
        SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
        StreamRequestTypes: { START: 'start', STOP: 'stop' },
      },
    },
  });
  platform.initializePrinters();
  return { platform, logs };
}

/** A real child process that records its arguments and ignores SIGTERM, like a stuck FFmpeg. */
function createCamera(t, printer = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'bambu-test-'));
  const argsPath = join(directory, 'args');
  const ffmpegPath = join(directory, 'ffmpeg.mjs');
  writeFileSync(ffmpegPath, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
process.stderr.write('ready');
setInterval(() => {}, 1000);
`);
  chmodSync(ffmpegPath, 0o755);
  const { platform, logs } = createPlatform({ ...printer, ffmpegPath });
  const camera = Object.assign(Object.create(BambuCameraAccessory.prototype), {
    context: { printerId: basePrinter.serialNumber },
    relayPort: 25000,
    snapshotTmpPath: join(directory, 'snapshot.jpg'),
    pendingSessions: new Map(),
    ongoingSessions: new Map(),
    returnSockets: new Map(),
    stoppingSessions: new Set(),
    terminationTimers: new Map(),
    snapshotProcesses: new Set(),
    recordingConsumers: new Map(),
    prebufferFragments: [],
    platform,
    recordingConfig: {
      videoCodec: { resolution: [1280, 720, 15], parameters: { bitRate: 1500, iFrameInterval: 4000, profile: 0, level: 2 } },
      mediaContainerConfiguration: { fragmentLength: 4000 },
    },
  });
  const children = [];
  t.after(() => {
    children.forEach(child => child.kill('SIGKILL'));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    camera, logs,
    async started(child) {
      children.push(child);
      await once(child.stderr, 'data');
      return JSON.parse(readFileSync(argsPath, 'utf8'));
    },
  };
}

function startStream(camera) {
  camera.pendingSessions.set('session', {
    videoSSRC: 1, videoCryptoSuite: 0, targetAddress: '192.0.2.2', targetVideoPort: 5000,
    videoKey: Buffer.alloc(16), videoSalt: Buffer.alloc(14),
  });
  camera.handleStreamRequest({
    sessionID: 'session', type: 'start',
    video: { width: 1280, height: 720, fps: 15, max_bit_rate: 800, mtu: 1316, profile: 0, level: 2, pt: 99 },
  }, error => assert.ifError(error));
  return camera.ongoingSessions.get('session');
}

const values = (args, flag) => args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []);

for (const action of ['stop', 'shutdown']) {
  test(`#4: ${action} kills a live stream process that ignores SIGTERM`, { timeout: 15_000 }, async t => {
    const { camera, logs, started } = createCamera(t);
    const child = startStream(camera);
    await started(child);
    const startedAt = Date.now();
    if (action === 'stop') {
      camera.handleStreamRequest({ sessionID: 'session', type: 'stop' }, () => {});
    } else {
      camera.shutdown();
    }
    const [, signal] = await once(child, 'close');
    assert.equal(signal, 'SIGKILL');
    assert.ok(Date.now() - startedAt < 4500, 'must finish before Homebridge exits after 5 seconds');
    assert.equal(camera.ongoingSessions.size, 0);
    assert.equal(camera.terminationTimers.size, 0);
    assert.equal(Object.values(logs).flat().some(message => message.includes('testcode')), false);
  });
}

test('output from a replaced unified process is ignored', async t => {
  const { camera, started } = createCamera(t);
  camera.startUnifiedPipeline(true, false);
  const old = camera.unifiedProcess;
  await started(old);
  camera.stopUnifiedPipeline();
  camera.unifiedProcess = new EventEmitter();
  old.stdout.emit('data', Buffer.from('stale'));
  assert.equal(camera.recordingParserBuffer.length, 0);
});

for (const [cameraBitrate, live, recording, relay] of [
  [undefined, '800k', '1500k', '1500k'],
  [4000, '4000k', '4000k', '4000k'],
  [500, '500k', '500k', '1500k'],
  [99_999, '10000k', '10000k', '10000k'],
]) {
  test(`#8: cameraBitrate=${cameraBitrate} sets live, recording and relay bitrates`, async t => {
    const { camera, started } = createCamera(t, { cameraBitrate });
    assert.deepEqual(values(await started(startStream(camera)), '-b:v'), [live]);
    camera.startUnifiedPipeline(true, true);
    assert.deepEqual(values(await started(camera.unifiedProcess), '-b:v'), [recording, relay]);
  });
}

for (const [os, configured, expected, warnings] of [
  ['linux', undefined, 'libx264', 0],
  ['linux', 'h264_videotoolbox', 'libx264', 1],
  ['darwin', undefined, 'h264_videotoolbox', 0],
  ['darwin', 'libx264', 'libx264', 0],
]) {
  test(`#9: ${os} with cameraVideoCodec=${configured} uses ${expected}`, t => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...original, value: os });
    t.after(() => Object.defineProperty(process, 'platform', original));
    const { platform, logs } = createPlatform({ cameraVideoCodec: configured });
    assert.equal(platform.getCameraVideoCodec(basePrinter.serialNumber), expected);
    assert.equal(logs.warn.length, warnings);
  });
}

test('#7: diagnoses early disconnects, slows down, and recovers after a report', t => {
  const client = Object.assign(new EventEmitter(), {
    connected: true,
    options: { reconnectPeriod: 5000 },
    subscribe: t.mock.fn((topic, options, callback) => callback(null)),
    publish: t.mock.fn((topic, body, options, callback) => callback()),
  });
  const { platform, logs } = createPlatform();
  platform.attachMqttHandlers(basePrinter.serialNumber, client);

  const publishes = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    client.emit('connect');
    publishes.push(client.publish.mock.callCount());
    client.emit('offline');
    client.emit('close');
    assert.equal(client.options.reconnectPeriod, attempt < 3 ? 5000 : 60_000);
  }
  assert.deepEqual(publishes, [1, 2, 2, 2, 3]);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /serial number/);
  assert.equal(client.subscribe.mock.calls[0].arguments[0], 'device/01S00C123456789/report');

  client.emit('connect');
  client.emit('message', 'device/01S00C123456789/report', Buffer.from('{"print":{"gcode_state":"IDLE"}}'));
  client.emit('offline');
  assert.equal(client.options.reconnectPeriod, 5000);
  assert.equal(platform.printers.get(basePrinter.serialNumber).earlyDisconnects, 0);
});

test('#6: the print switch is only left out when explicitly disabled', () => {
  for (const [enablePrintControl, expected] of [[undefined, true], [true, true], [false, false]]) {
    const { platform } = createPlatform({ enablePrintControl });
    const kinds = [];
    Object.assign(platform, { accessories: new Map(), createAccessoryHandler: kind => kinds.push(kind) });
    Object.assign(platform.api, {
      platformAccessory: class {
        context = {};
      },
      registerPlatformAccessories() {},
    });
    platform.api.hap.uuid = { generate: id => id };
    platform.discoverDevices();
    assert.equal(kinds.includes('printControl'), expected);
  }
});
