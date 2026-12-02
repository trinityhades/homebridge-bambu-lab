import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

import { BambuCameraAccessory } from '../dist/cameraAccessory.js';
import { BambuPlatform } from '../dist/platform.js';

function createCamera(t) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdio = [null, child.stdout, child.stderr, new EventEmitter()];
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const camera = Object.assign(Object.create(BambuCameraAccessory.prototype), {
    context: { printerId: 'test-printer' },
    relayPort: 25000,
    snapshotTmpPath: '/tmp/bambu-test-snapshot.jpg',
    pendingSessions: new Map(),
    ongoingSessions: new Map(),
    platform: {
      log: { info() {}, debug() {} },
      getCameraStreamUrl: () => 'rtsps://192.0.2.1/stream',
      getFfmpegPath: () => 'ffmpeg',
      getCameraVideoCodec: () => 'h264_videotoolbox',
      api: {
        hap: {
          H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
          H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
          SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
          StreamRequestTypes: { START: 'start' },
        },
      },
    },
    recordingConfig: {
      videoCodec: {
        resolution: [1280, 720, 15],
        parameters: { bitRate: 1500, iFrameInterval: 4000, profile: 0, level: 2 },
      },
      mediaContainerConfiguration: { fragmentLength: 4000 },
    },
  });
  return { camera, spawn };
}

function assertSoftwareEncoding(args, presets) {
  assert.equal(args.includes('-realtime'), false);
  assert.equal(args.includes('h264_videotoolbox'), false);
  assert.deepEqual(args.flatMap((arg, i) => arg === '-codec:v' ? [args[i + 1]] : []), presets.map(() => 'libx264'));
  assert.deepEqual(args.flatMap((arg, i) => arg === '-preset' ? [args[i + 1]] : []), presets);
}

for (const [hasHksv, hasMotion] of [[false, true], [true, false], [true, true]]) {
  test(`unified pipeline uses software encoding with HKSV=${hasHksv}, motion=${hasMotion}`, t => {
    const { camera, spawn } = createCamera(t);
    camera.startUnifiedPipeline(hasHksv, hasMotion);
    assert.equal(spawn.mock.callCount(), 1);
    assertSoftwareEncoding(spawn.mock.calls[0].arguments[1], hasHksv ? ['veryfast', 'ultrafast'] : ['ultrafast']);
  });
}

for (const relay of [false, true]) {
  test(`live stream uses software encoding via ${relay ? 'relay' : 'direct input'}`, t => {
    const { camera, spawn } = createCamera(t);
    if (relay) {
      camera.unifiedProcess = new EventEmitter();
    }
    camera.pendingSessions.set('session', {
      videoSSRC: 1,
      videoCryptoSuite: 0,
      targetAddress: '192.0.2.2',
      targetVideoPort: 5000,
      videoKey: Buffer.alloc(16),
      videoSalt: Buffer.alloc(14),
    });
    const callback = t.mock.fn();
    camera.handleStreamRequest({
      sessionID: 'session',
      type: 'start',
      video: { width: 1280, height: 720, fps: 15, max_bit_rate: 1500, mtu: 1316, profile: 0, level: 2, pt: 99 },
    }, callback);
    assert.equal(callback.mock.callCount(), 1);
    assert.deepEqual(callback.mock.calls[0].arguments, []);
    assert.equal(spawn.mock.callCount(), 1);
    assertSoftwareEncoding(spawn.mock.calls[0].arguments[1], ['ultrafast']);
  });
}

for (const configured of ['h264_videotoolbox', 'libx264']) {
  for (const legacy of [false, true]) {
    test(`ignores ${configured} in ${legacy ? 'legacy' : 'multi-printer'} configuration`, () => {
      const warnings = [];
      const printer = {
        name: 'Test Printer',
        ipAddress: '192.0.2.1',
        serialNumber: 'test-printer',
        lanAccessCode: 'test-code',
        cameraVideoCodec: configured,
      };
      const platform = Object.assign(Object.create(BambuPlatform.prototype), {
        configTyped: legacy ? printer : { printers: [printer] },
        printers: new Map(),
        log: { info() {}, warn: message => warnings.push(message) },
      });
      platform.initializePrinters();
      assert.equal(platform.printers.get('test-printer').config.cameraVideoCodec, undefined);
      assert.equal(warnings.length, configured === 'h264_videotoolbox' ? 1 : 0);
      if (warnings.length) {
        assert.match(warnings[0], /ignoring unsupported legacy cameraVideoCodec setting.*libx264/);
      }
      assert.equal(printer.cameraVideoCodec, configured);
    });
  }
}
