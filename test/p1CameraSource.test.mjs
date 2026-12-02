import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import tls from 'node:tls';

import { P1CameraSource } from '../dist/p1CameraSource.js';

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

function packet(frame = jpeg) {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(frame.length);
  return Buffer.concat([header, frame]);
}

class CameraSocket extends EventEmitter {
  writes = [];
  destroyed = false;
  setTimeout() {
    return this;
  }
  write(data) {
    this.writes.push(Buffer.from(data));
    return true;
  }
  destroy(error) {
    if (!this.destroyed) {
      this.destroyed = true;
      if (error) {
        this.emit('error', error);
      }
      this.emit('close');
    }
    return this;
  }
}

function setup(t) {
  const sockets = [];
  const connect = t.mock.method(tls, 'connect', () => {
    const socket = new CameraSocket();
    sockets.push(socket);
    return socket;
  });
  syncBuiltinESMExports();
  const warnings = [];
  const source = new P1CameraSource(
    { host: '192.0.2.1', accessCode: 'testcode', rejectUnauthorized: true },
    { warn: message => warnings.push(message), debug() {} },
  );
  t.after(() => {
    source.dispose();
    connect.mock.restore();
    syncBuiltinESMExports();
  });
  return { source, sockets, connect, warnings };
}

function sink(frames = []) {
  return new Writable({
    write(frame, encoding, callback) {
      frames.push(Buffer.from(frame));
      callback();
    },
  });
}

test('authenticates once and shares fragmented/coalesced camera frames between consumers', t => {
  const { source, sockets, connect } = setup(t);
  const first = [];
  const second = [];
  const detachFirst = source.attach(sink(first));
  const detachSecond = source.attach(sink(second));
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(connect.mock.calls[0].arguments[0], { host: '192.0.2.1', port: 6000, rejectUnauthorized: true });
  const socket = sockets[0];
  socket.emit('secureConnect');
  const auth = socket.writes[0];
  assert.equal(auth.length, 80);
  assert.equal(auth.readUInt32LE(0), 0x40);
  assert.equal(auth.readUInt32LE(4), 0x3000);
  assert.equal(auth.subarray(16, 48).toString('ascii').replace(/\0/g, ''), 'bblp');
  assert.equal(auth.subarray(48).toString('ascii').replace(/\0/g, ''), 'testcode');

  const data = Buffer.concat([packet(), packet()]);
  socket.emit('data', data.subarray(0, 5));
  socket.emit('data', data.subarray(5, 19));
  assert.equal(first.length, 0);
  socket.emit('data', data.subarray(19));
  assert.deepEqual(first, [jpeg, jpeg]);
  assert.deepEqual(second, first);
  detachFirst();
  assert.equal(socket.destroyed, false);
  detachSecond();
  assert.equal(socket.destroyed, true);
});

test('drops whole frames for a blocked consumer without blocking other consumers', t => {
  const { source, sockets } = setup(t);
  const pending = [];
  const slowFrames = [];
  const fastFrames = [];
  const slow = new Writable({
    highWaterMark: 1,
    write(frame, encoding, callback) {
      slowFrames.push(Buffer.from(frame));
      pending.push(callback);
    },
  });
  source.attach(slow);
  source.attach(sink(fastFrames));
  sockets[0].emit('data', Buffer.concat([packet(), packet()]));
  assert.equal(slowFrames.length, 1);
  assert.equal(fastFrames.length, 2);
  pending.shift()();
  sockets[0].emit('data', packet());
  assert.equal(slowFrames.length, 2);
  assert.equal(fastFrames.length, 3);
  pending.shift()();
});

for (const kind of ['oversized length', 'invalid JPEG']) {
  test(`rejects ${kind} without forwarding malformed frames`, t => {
    const { source, sockets, warnings } = setup(t);
    const frames = [];
    source.attach(sink(frames));
    const malformed = kind === 'invalid JPEG' ? packet(Buffer.alloc(6)) : Buffer.alloc(16);
    if (kind === 'oversized length') {
      malformed.writeUInt32LE(8 * 1024 * 1024 + 1);
    }
    sockets[0].emit('data', malformed);
    assert.equal(sockets[0].destroyed, true);
    assert.equal(frames.length, 0);
    assert.match(warnings[0], /Invalid P1 camera/);
  });
}

test('reconnects after a timeout, resets partial frames, and cancels retries when detached', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { source, sockets } = setup(t);
  const frames = [];
  const detach = source.attach(sink(frames));
  sockets[0].emit('data', packet().subarray(0, 5));
  sockets[0].emit('timeout');
  t.mock.timers.tick(3000);
  assert.equal(sockets.length, 2);
  sockets[1].emit('secureConnect');
  assert.equal(sockets[1].writes.length, 1);
  sockets[1].emit('data', packet());
  assert.deepEqual(frames, [jpeg]);
  sockets[1].destroy();
  detach();
  t.mock.timers.tick(30_000);
  assert.equal(sockets.length, 2);
});

test('rejects invalid credentials before opening a connection', () => {
  assert.throws(() => new P1CameraSource(
    { host: '192.0.2.1', accessCode: 'x'.repeat(33), rejectUnauthorized: false },
    { warn() {}, debug() {} },
  ), /LAN access code/);
});
