import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { BambuCameraAccessory } from '../dist/cameraAccessory.js';
import { BambuPlatform } from '../dist/platform.js';

function createCamera(t, native = true) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdio = [child.stdin, child.stdout, child.stderr, new EventEmitter()];
  child.kill = t.mock.fn();
  child.exitCode = null;
  child.signalCode = null;
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const release = t.mock.fn();
  const camera = Object.assign(Object.create(BambuCameraAccessory.prototype), {
    context: { printerId: 'test-printer' },
    relayPort: 25000,
    snapshotTmpPath: '/tmp/bambu-native-test-snapshot.jpg',
    pendingSessions: new Map(),
    ongoingSessions: new Map(),
    stoppingSessions: new Set(),
    returnSockets: new Map(),
    snapshotProcesses: new Set(),
    terminationTimers: new Map(),
    recordingConsumers: new Map(),
    prebufferFragments: [],
    nativeSource: native ? { attach: t.mock.fn(() => release), dispose: t.mock.fn() } : undefined,
    platform: {
      log: { info() {}, debug() {}, error() {} },
      getCameraStreamUrl: () => 'rtsps://192.0.2.1/stream',
      getFfmpegPath: () => 'ffmpeg',
      getCameraVideoCodec: () => 'libx264',
      getCameraBitrateKbps: () => undefined,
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
  return { camera, spawn, child, release };
}

for (const [hasHksv, hasMotion] of [[false, true], [true, false], [true, true]]) {
  test(`native input feeds unified FFmpeg with HKSV=${hasHksv}, motion=${hasMotion}`, t => {
    const { camera, spawn, child, release } = createCamera(t);
    camera.startUnifiedPipeline(hasHksv, hasMotion);
    const [, args, options] = spawn.mock.calls[0].arguments;
    assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
    assert.equal(args.includes('-rtsp_transport'), false);
    assert.equal(options.stdio[0], 'pipe');
    assert.equal(camera.nativeSource.attach.mock.calls[0].arguments[0], child.stdin);
    child.emit('close', 0, 'SIGTERM');
    assert.equal(release.mock.callCount(), 1);
  });
}

test('native snapshots use shared JPEG input even when a unified pipeline is running', t => {
  const { camera, spawn, child, release } = createCamera(t);
  camera.unifiedProcess = new EventEmitter();
  const callback = t.mock.fn();
  camera.handleSnapshotRequest({ width: 640, height: 360 }, callback);
  const args = spawn.mock.calls[0].arguments[1];
  assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
  child.stdout.emit('data', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  child.emit('close', 0);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(callback.mock.calls[0].arguments[0], undefined);
  assert.equal(camera.snapshotProcesses.size, 0);
  assert.equal(release.mock.callCount(), 1);
});

test('snapshot spawn errors complete the callback once even when close also fires', t => {
  const { camera, child } = createCamera(t);
  const callback = t.mock.fn();
  camera.handleSnapshotRequest({ width: 640, height: 360 }, callback);
  const error = new Error('spawn failed');
  child.emit('error', error);
  child.emit('close', -2);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(callback.mock.calls[0].arguments[0], error);
});

test('an old unified process closing cannot overwrite its replacement', t => {
  const { camera, child } = createCamera(t);
  camera.startUnifiedPipeline(false, true);
  const replacement = new EventEmitter();
  camera.unifiedProcess = replacement;
  child.emit('close', 0);
  assert.equal(camera.unifiedProcess, replacement);
});

test('shutdown stops FFmpeg and the native source without restarting the pipeline', t => {
  const { camera, child, spawn } = createCamera(t);
  camera.startUnifiedPipeline(false, true);
  camera.shutdown();
  child.emit('close', 0, 'SIGTERM');
  camera.updateUnifiedPipelineState();
  assert.equal(child.kill.mock.calls[0].arguments[0], 'SIGTERM');
  assert.equal(camera.nativeSource.dispose.mock.callCount(), 1);
  assert.equal(spawn.mock.callCount(), 1);
});

for (const [native, relay] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`live input selection with native=${native}, relay available=${relay}`, t => {
    const { camera, spawn } = createCamera(t, native);
    if (relay) {
      camera.unifiedProcess = new EventEmitter();
    }
    camera.pendingSessions.set('session', {
      videoSSRC: 1, videoCryptoSuite: 0, targetAddress: '192.0.2.2', targetVideoPort: 5000,
      videoKey: Buffer.alloc(16), videoSalt: Buffer.alloc(14),
    });
    const callback = t.mock.fn();
    camera.handleStreamRequest({
      sessionID: 'session', type: 'start',
      video: { width: 1280, height: 720, fps: 15, max_bit_rate: 1500, mtu: 1316, profile: 0, level: 2, pt: 99 },
    }, callback);
    assert.equal(callback.mock.callCount(), 1);
    assert.deepEqual(callback.mock.calls[0].arguments, []);
    const args = spawn.mock.calls[0].arguments[1];
    const input = args[args.indexOf('-i') + 1];
    if (native) {
      assert.equal(camera.nativeSource.attach.mock.callCount(), 1);
      assert.equal(input, 'pipe:0');
    } else {
      assert.match(input, relay ? /^udp:\/\/127\.0\.0\.1:/ : /^rtsps:/);
    }
  });
}

for (const model of ['P1S', 'P1P', 'X1 Carbon']) {
  for (const override of [undefined, 'rtsp://192.0.2.2:8554/printer']) {
    test(`${model} selects ${override ? 'custom RTSP' : 'its native/default camera'} input`, () => {
      const platform = Object.assign(Object.create(BambuPlatform.prototype), {
        printers: new Map([['printer', { config: {
          model, ipAddress: '192.0.2.1', lanAccessCode: 'testcode', cameraRtspUrl: override,
          rejectUnauthorized: model === 'P1P',
        } }]]),
      });
      if (!override && model.startsWith('P1')) {
        assert.deepEqual(platform.getNativeCameraConfig('printer'), {
          host: '192.0.2.1', accessCode: 'testcode', rejectUnauthorized: model === 'P1P',
        });
        assert.equal(platform.getCameraStreamUrl('printer'), undefined);
      } else {
        assert.equal(platform.getNativeCameraConfig('printer'), undefined);
        assert.equal(platform.getCameraStreamUrl('printer'), override ?? 'rtsps://bblp:testcode@192.0.2.1:322/streaming/live/1');
      }
    });
  }
}
