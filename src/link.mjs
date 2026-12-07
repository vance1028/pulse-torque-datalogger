import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { frame, consume } from '../tools/bench.mjs';

const host = '127.0.0.1';

// 与一台现场替身保持接入：自动重连、跟踪设备代次（boot）、
// 恢复后按 position 游标补齐历史。重复推送按 boot:position 去重，
// 补到的重复最终报文不会再消耗一个新螺位。
export class DeviceLink {
  constructor({ id, mode, port, onEvent, onState, reconnectMs = 30 }) {
    this.id = id;
    this.mode = mode;
    this.port = port;
    this.onEvent = onEvent;
    this.onState = onState;
    this.reconnectMs = reconnectMs;
    this.boot = null;
    this.position = 0;
    this.seen = new Set();
    this.connected = false;
    this.stopped = false;
    this.requestSeq = 0;
    this.socket = null;
  }

  start() {
    if (this.mode === 'udp') this.startUdp();
    else this.dial();
  }

  dial() {
    if (this.stopped) return;
    const socket = createConnection({ port: this.port, host });
    this.socket = socket;
    socket.on('error', () => {});
    const read = consume(this.mode, (message) => this.handle(message));
    socket.on('data', (block) => {
      try { read(block); } catch { socket.destroy(); }
    });
    socket.once('connect', () => {
      this.connected = true;
      this.send({ id: `${this.id}-hello-${++this.requestSeq}`, op: 'hello' });
    });
    socket.once('close', () => {
      this.connected = false;
      this.onState({ connected: false });
      if (!this.stopped) setTimeout(() => this.dial(), this.reconnectMs);
    });
  }

  startUdp() {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('message', (packet) => {
      try { this.handle(JSON.parse(packet)); } catch { /* 忽略无效数据报 */ }
    });
    this.connected = true;
    this.send({ id: `${this.id}-listen-${++this.requestSeq}`, op: 'listen' });
  }

  // 重新订阅并请求历史补齐；TCP 重连后由 hello 触发，UDP 恢复后需手动调用。
  resync() {
    if (this.mode === 'udp') this.send({ id: `${this.id}-listen-${++this.requestSeq}`, op: 'listen' });
    if (!this.connected) return;
    const request = { id: `${this.id}-history-${++this.requestSeq}`, op: 'history', after: this.position };
    if (this.boot != null) request.boot = this.boot;
    this.send(request);
  }

  send(message) {
    const payload = frame(message, this.mode);
    if (this.mode === 'udp') this.socket.send(payload, this.port, host);
    else this.socket.write(payload);
  }

  handle(message) {
    if (message.type === 'hello') {
      const rebooted = this.boot !== null && message.boot !== this.boot;
      if (rebooted) this.position = 0; // 设备重启后旧游标失效
      this.boot = message.boot;
      this.connected = true;
      this.onState({ connected: true, boot: this.boot, rebooted });
      this.resync();
      return;
    }
    if (message.type === 'history') {
      for (const event of message.events) this.accept(event);
      this.onState({
        history: {
          boot: message.boot,
          gap: message.gap,
          events: message.events.length,
          received: message.received,
        },
      });
      return;
    }
    this.accept(message);
  }

  accept(message) {
    if (typeof message.position !== 'number') return;
    const key = `${message.boot}:${message.position}`;
    if (this.seen.has(key)) return; // 同一报文重复到达不再消费
    this.seen.add(key);
    if (this.boot !== message.boot) {
      this.boot = message.boot;
      this.position = message.position;
    } else {
      this.position = Math.max(this.position, message.position);
    }
    this.onEvent(message);
  }

  close() {
    this.stopped = true;
    if (this.mode === 'udp') this.socket?.close();
    else this.socket?.destroy();
  }
}
