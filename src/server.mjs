import { createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { frame, consume } from '../tools/bench.mjs';
import { connectService, defaultConfig } from './service.mjs';

const host = '127.0.0.1';

// 班长与领用端的联机入口：UTF-8 JSON 行协议，每条请求带 id。
export function createApi(service) {
  const ops = {
    'create-order': (p) => service.createOrder(p),
    order: (p) => service.orderSummary(service.mustOrder(p.orderId)),
    release: (p) => service.release(p.orderId, p),
    rework: (p) => service.rework(p.orderId),
    pickup: (p) => service.pickup(p.orderId, p.at),
    trial: (p) => service.chooseTrial(p.orderId, p.at),
    swap: (p) => service.chooseSwap(p.orderId, p.at),
    percussion: (p) => service.percussion(p.orderId, p.at),
    disassemble: (p) => service.disassemble(p.orderId, p.at, p.holes),
    'close-decision': (p) => service.closeDecision(p.orderId),
    review: (p) => service.review(p.device),
    reception: () => service.reception(),
    status: () => service.status(),
  };
  return createServer((connection) => {
    const read = consume('line', async (message) => {
      const op = ops[message.op];
      let reply;
      if (!op) {
        reply = { id: message.id, ok: false, error: '未知动作' };
      } else {
        try {
          reply = { id: message.id, ok: true, result: await op(message) };
        } catch (error) {
          reply = { id: message.id, ok: false, error: error.message };
        }
      }
      connection.write(frame(reply, 'line'));
    });
    connection.on('data', (block) => {
      try { read(block); } catch { connection.destroy(); }
    });
    connection.on('error', () => {});
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // 用法：node src/server.mjs <台架地址.json> [台架配置.json]
  const addresses = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const fixtureFile = process.argv[3] ?? new URL('../fixtures/station.json', import.meta.url);
  const fixture = JSON.parse(await readFile(fixtureFile, 'utf8'));
  const linked = await connectService(defaultConfig(fixture), addresses);
  const api = createApi(linked.service);
  api.listen(0, host);
  await once(api, 'listening');
  process.stdout.write(JSON.stringify({ port: api.address().port }) + '\n');
  const stop = () => { linked.close(); api.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
