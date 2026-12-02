import { connect, type TLSSocket } from 'node:tls';
import type { Writable } from 'node:stream';
import type { Logging } from 'homebridge';

const HEADER_BYTES = 16;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const RECONNECT_DELAY_MS = 3000;
const CAMERA_TIMEOUT_MS = 15_000;

export interface P1CameraConfig {
  host: string;
  accessCode: string;
  rejectUnauthorized: boolean;
}

export class P1CameraSource {
  private socket?: TLSSocket;
  private reconnectTimer?: NodeJS.Timeout;
  private buffer = Buffer.alloc(0);
  private readonly consumers = new Map<Writable, () => void>();
  private readonly blockedConsumers = new Set<Writable>();
  private disposed = false;

  constructor(
    private readonly config: P1CameraConfig,
    private readonly log: Pick<Logging, 'warn' | 'debug'>,
  ) {
    if (!/^[\x20-\x7e]{1,32}$/.test(config.accessCode)) {
      throw new Error('P1 camera requires a LAN access code containing 1-32 ASCII characters.');
    }
  }

  attach(input: Writable): () => void {
    if (this.disposed || input.destroyed) {
      throw new Error('Cannot attach a closed P1 camera input.');
    }

    const onError = (error: Error) => {
      this.log.warn(`P1 camera FFmpeg input failed: ${error.message}`);
      this.consumers.get(input)?.();
    };
    const onDrain = () => this.blockedConsumers.delete(input);
    const release = () => {
      input.off('close', release);
      input.off('error', onError);
      input.off('drain', onDrain);
      this.consumers.delete(input);
      this.blockedConsumers.delete(input);
      if (this.consumers.size === 0) {
        this.disconnect();
      }
    };
    input.once('close', release);
    input.once('error', onError);
    input.on('drain', onDrain);
    this.consumers.set(input, release);

    if (!this.socket && !this.reconnectTimer) {
      this.openConnection();
    }
    return release;
  }

  dispose(): void {
    this.disposed = true;
    for (const [input, release] of this.consumers) {
      release();
      input.destroy();
    }
    this.disconnect();
  }

  private disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const socket = this.socket;
    this.socket = undefined;
    this.buffer = Buffer.alloc(0);
    socket?.destroy();
  }

  private openConnection(): void {
    const socket = connect({
      host: this.config.host,
      port: 6000,
      rejectUnauthorized: this.config.rejectUnauthorized,
    });
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    let failed = false;

    socket.setTimeout(CAMERA_TIMEOUT_MS);
    socket.once('secureConnect', () => {
      const auth = Buffer.alloc(80);
      auth.writeUInt32LE(0x40, 0);
      auth.writeUInt32LE(0x3000, 4);
      auth.write('bblp', 16, 'ascii');
      auth.write(this.config.accessCode, 48, 'ascii');
      socket.write(auth);
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.socket === socket) {
        this.consume(chunk);
      }
    });
    socket.once('timeout', () => socket.destroy(new Error('P1 camera connection timed out.')));
    socket.on('error', (error: Error) => {
      failed = true;
      this.log.warn(`P1 camera connection failed: ${error.message}`);
    });
    socket.once('close', () => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = undefined;
      this.buffer = Buffer.alloc(0);
      if (!failed) {
        this.log.warn('P1 camera connection closed. Check the LAN access code if this keeps happening.');
      }
      if (!this.disposed && this.consumers.size > 0) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          this.openConnection();
        }, RECONNECT_DELAY_MS);
      }
    });
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= HEADER_BYTES) {
      const frameBytes = this.buffer.readUInt32LE(0);
      if (frameBytes < 4 || frameBytes > MAX_FRAME_BYTES) {
        this.socket?.destroy(new Error(`Invalid P1 camera frame size: ${frameBytes}`));
        return;
      }
      if (this.buffer.length < HEADER_BYTES + frameBytes) {
        return;
      }

      const frame = this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + frameBytes);
      this.buffer = this.buffer.subarray(HEADER_BYTES + frameBytes);
      if (frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(frame.length - 2) !== 0xffd9) {
        this.socket?.destroy(new Error('Invalid P1 camera JPEG frame.'));
        return;
      }

      for (const input of this.consumers.keys()) {
        if (this.blockedConsumers.has(input)) {
          this.log.debug('Skipping a P1 camera frame for a slow FFmpeg input.');
        } else if (!input.write(frame)) {
          this.blockedConsumers.add(input);
        }
      }
    }
  }
}
