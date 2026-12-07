import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { start, frame, consume } from '../tools/bench.mjs';
import { connectService, defaultConfig } from '../src/service.mjs';
import { createApi } from '../src/server.mjs';

const host = '127.0.0.1';
const fixture = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));

const ORDER = {
  id: 'wo-1',
  product: 'rig-a',
  piece: 'r7',
  holes: ['H1', 'H2', 'H3', 'H4'],
  tools: { H1: 'gun-old', H2: 'gun-old', H3: 'gun-pro', H4: 'gun-pro' },
  profile: 'base',
  prior: { accepted: ['H1', 'H3'], suspect: ['H2', 'H4'] },
};

async function open(port, mode = 'line') {
  const socket = createConnection({ port, host });
  const queue = [];
  const read = consume(mode, (message) => queue.push(message));
  socket.on('data', (block) => read(block));
  await once(socket, 'connect');
  return {
    socket,
    send(message) { socket.write(frame(message, mode)); },
    async read() {
      const deadline = Date.now() + 3000;
      while (!queue.length && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.ok(queue.length, '对端未返回数据');
      return queue.shift();
    },
    close() { socket.destroy(); },
  };
}

async function waitFor(check, what) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const value = check();
      if (value) return value;
    } catch { /* 继续等待 */ }
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.ok(false, `等待超时: ${what}`);
}

async function setup(custom = fixture) {
  const bench = await start(custom);
  const control = await open(bench.addresses.controller);
  const linked = await connectService(defaultConfig(custom), bench.addresses,
    { reconnectMs: 20, settleMs: 80 });
  return {
    bench,
    control,
    service: linked.service,
    resync: linked.resync,
    async advance(to) { control.send({ op: 'advance', to }); await control.read(); },
    async inject(id, kind, body) { control.send({ op: 'inject', id, kind, body }); await control.read(); },
    async controlOp(op, id) { control.send(id ? { op, id } : { op }); return control.read(); },
    async close() { linked.close(); control.close(); await bench.close(); },
  };
}

test('实时接入保留工位、工具世代、批次号、目标与观测时间', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(12);
    await waitFor(() => t.service.records.length === 5, '来件到齐');

    const h2 = t.service.records.find((r) => r.kind === 'torque' && r.hole === 'H2');
    assert.equal(h2.station, 'n0');
    assert.equal(h2.piece, 'r7');
    assert.equal(h2.generation, 'legacy');
    assert.equal(h2.boot, 7);
    assert.equal(h2.cycle, 8);
    assert.equal(h2.at, 4);
    assert.deepEqual(h2.target, { torque: [5.6, 6.3], angle: [35, 62] });
    assert.equal(h2.pass, true);
    assert.equal(h2.certain, false); // 旧枪不宣布实际孔位
    assert.equal(h2.solid, false); // 弱定位 + 末值枪

    const h4 = t.service.records.find((r) => r.kind === 'torque' && r.hole === 'H4');
    assert.equal(h4.generation, 'curve');
    assert.equal(h4.boot, 11);
    assert.equal(h4.cycle, 1);
    assert.deepEqual(h4.phases, [0, 2, 6.2]);
    assert.equal(h4.certain, true);
    assert.equal(h4.solid, false); // 定位质量 weak

    const release = t.service.release('wo-1');
    const status = Object.fromEntries(release.holes.map((h) => [h.hole, h.status]));
    assert.deepEqual(status, { H1: 'released', H2: 'suspect', H3: 'released', H4: 'suspect' });

    // 实际判定列出卷入相邻孔可能后的全部复验点
    const reverify = Object.fromEntries(release.reverify.map((r) => [r.hole, r.reasons]));
    assert.ok(reverify.H1.some((s) => s.includes('相邻孔 H2')));
    assert.ok(reverify.H3.some((s) => s.includes('相邻孔 H2')));
    assert.ok(reverify.H2.some((s) => s.includes('未证实')));
    assert.ok(reverify.H4.some((s) => s.includes('未证实')));

    // 凭据可按螺位查询
    const single = t.service.release('wo-1', { hole: 'H2' });
    assert.equal(single.holes.length, 1);
    assert.equal(single.holes[0].evidence[0].gun, 'ga');
  } finally {
    await t.close();
  }
});

test('重复最终报文不再消耗新螺位，超次数铝件只许换新试样', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(12);
    await waitFor(() => t.service.records.length === 5, '来件到齐');

    // 原样补到的同一最终报文（gun+boot+cycle 相同）
    await t.inject('gun-old', 'torque',
      { gun: 'ga', boot: 7, cycle: 8, hole: 'H2', peak: 6, deg: 48, profile: 'base' });
    assert.equal(t.service.duplicates, 1);
    assert.equal(t.service.attempts.get('r7|H2'), 1);

    await t.inject('gun-old', 'torque',
      { gun: 'ga', boot: 7, cycle: 9, hole: 'H2', peak: 6, deg: 48, profile: 'base' });
    await t.inject('gun-old', 'torque',
      { gun: 'ga', boot: 7, cycle: 9, hole: 'H2', peak: 6, deg: 48, profile: 'base' });
    assert.equal(t.service.attempts.get('r7|H2'), 2); // 重复报文未消耗次数

    await t.inject('gun-old', 'torque',
      { gun: 'ga', boot: 7, cycle: 10, hole: 'H2', peak: 6, deg: 48, profile: 'base' });
    assert.equal(t.service.attempts.get('r7|H2'), 3);

    const release = t.service.release('wo-1', { hole: 'H2' });
    assert.equal(release.holes[0].status, 'replacement-only');
    assert.equal(release.holes[0].attempts, 3);
    assert.equal(release.holes[0].maxActions, 2);
    assert.equal(release.holes[0].evidence.at(-1).overLimit, true);
    assert.ok(release.reverify.find((r) => r.hole === 'H2')
      .reasons.some((s) => s.includes('只许换新试样')));
  } finally {
    await t.close();
  }
});

test('拆装后旧曲线只解释永久变形，放行需新的一次实拧', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(10);
    await waitFor(() => t.service.records.length === 4, '来件到齐');

    t.service.disassemble('wo-1', 10, ['H4']);
    let release = t.service.release('wo-1', { hole: 'H4' });
    assert.equal(release.holes[0].status, 'suspect'); // 旧曲线不再算数
    assert.equal(release.holes[0].evidence.length, 0);
    assert.equal(release.holes[0].history.length, 1);
    assert.ok(release.holes[0].history[0].note.includes('永久变形'));

    await t.advance(11);
    await t.inject('finder', 'scan',
      { nest: 'n0', piece: 'r7', hole: 'H4', seenAt: 11, quality: 'strong' });
    await t.advance(12);
    await t.inject('gun-pro', 'torque',
      { gun: 'gb', boot: 11, cycle: 2, hole: 'H4', peak: 6.1, deg: 50, phases: [0, 2, 6.1], profile: 'base' });
    await waitFor(() => t.service.records.some((r) => r.kind === 'torque' && r.cycle === 2), '新实拧到达');

    release = t.service.release('wo-1', { hole: 'H4' });
    assert.equal(release.holes[0].status, 'released');
    assert.equal(release.holes[0].evidence.length, 1);
    assert.equal(release.holes[0].evidence[0].solid, true);
  } finally {
    await t.close();
  }
});

test('夹具争用排程与客户领取视图', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(24);
    await waitFor(() => t.service.records.length === 8, '来件到齐');

    const rework = t.service.rework('wo-1');
    assert.deepEqual(rework.suspect, ['H2', 'H4']);
    // 我方先用：窗口内 17 开始，32 出结果，37 归还
    assert.deepEqual(rework.fixture.weFirst, { start: 17, resultAt: 32, handbackAt: 37, withinWindow: true });
    // 后班预约先用：我们 38 才能上，53 出结果，已逾窗口
    assert.deepEqual(rework.fixture.afterOther, { start: 38, resultAt: 53, withinWindow: false });
    assert.equal(rework.fixture.booking.trial, 'r8-retest');
    // 换件路径：22 到位 + 7 分钟换件 + 4 分钟独立检验
    assert.equal(rework.swap.readyAt, 33);
    assert.equal(rework.swap.scanned, true); // r7b 已于 24 强定位

    const pickup = t.service.pickup('wo-1', 31);
    assert.deepEqual(pickup.delivered, ['H1', 'H3']); // 曾经交过的局部
    assert.deepEqual(pickup.usableNow, []); // 现在可用的螺位
    assert.equal(pickup.ifOtherFirstDelayedUntil, 53); // 另一个夹具使用权先做会迟到到 53
    assert.equal(pickup.ifOtherFirstWithinWindow, false);
    assert.equal(pickup.swapReadyAt, 33);
    assert.equal(pickup.partialAllowed, true);
  } finally {
    await t.close();
  }
});

test('试验与换件路径互斥，替件须真实扫描和力矩', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(24);
    await waitFor(() => t.service.records.length === 8, '来件到齐');

    // 先试验原件：不得另发敲击试验
    const plan = t.service.chooseTrial('wo-1', 25);
    assert.equal(plan.available, true);
    assert.throws(() => t.service.percussion('wo-1', 25), /不得另发敲击试验/);

    // 换件：锁住原受疑件，保留真实施作次数与封存事件
    t.service.chooseSwap('wo-1', 25);
    const original = t.service.pieceState('r7');
    assert.equal(original.locked, true);
    assert.equal(original.seals.length, 1);
    assert.equal(t.service.attempts.get('r7|H2'), 1);
    assert.throws(() => t.service.chooseTrial('wo-1', 26), /已封存/);

    // 替件必须有真实力矩；扫描已在 24 到位
    await t.advance(26);
    await t.inject('gun-pro', 'torque',
      { gun: 'gb', boot: 11, cycle: 2, hole: 'H2', peak: 6, deg: 50, phases: [0, 2, 6], profile: 'base' });
    await waitFor(() => t.service.records.some((r) => r.kind === 'torque' && r.piece === 'r7b'), '替件实拧');

    let release = t.service.release('wo-1', { hole: 'H2' });
    assert.equal(release.holes[0].status, 'awaiting-replacement'); // 独立检验未满 4 分钟

    await t.advance(31);
    await t.inject('finder', 'scan',
      { nest: 'n2', piece: 'r7b', hole: 'H2', seenAt: 31, quality: 'strong' });
    release = t.service.release('wo-1', { hole: 'H2' });
    assert.equal(release.holes[0].status, 'replaced');
    assert.equal(release.holes[0].replacement.piece, 'r7b');
    assert.equal(release.holes[0].replacement.verifiedAt, 30);
    // 代换到同一螺位后仍使用各自有效的枪标定
    assert.equal(release.holes[0].replacement.torque.gun, 'gb');
    assert.equal(release.holes[0].replacement.torque.boot, 11);
    assert.equal(release.holes[0].replacement.torque.profile, 'base');
    // 原件观测转为历史
    assert.equal(release.holes[0].evidence.length, 0);
    assert.equal(release.holes[0].history.length, 1);
  } finally {
    await t.close();
  }
});

test('断连补齐、记录缺口、重启后旁路结果的接收性', async () => {
  const custom = JSON.parse(JSON.stringify(fixture));
  custom.parameters.profiles.base.maxActions = 99;
  custom.events = [];
  const t = await setup(custom);
  try {
    t.service.createOrder(ORDER);
    await t.advance(2);
    await t.inject('finder', 'scan', { nest: 'n0', piece: 'r7', hole: 'H4', seenAt: 2, quality: 'strong' });
    await t.advance(3);
    await t.inject('finder', 'scan', { nest: 'n0', piece: 'r7', hole: 'H2', seenAt: 3, quality: 'strong' });
    await t.advance(4);
    await t.inject('gun-pro', 'torque',
      { gun: 'gb', boot: 11, cycle: 1, hole: 'H4', peak: 6, deg: 50, phases: [0, 2, 6], profile: 'base' });
    await waitFor(() => t.service.records.some((r) => r.kind === 'torque'), '首拧到达');
    assert.equal(t.service.release('wo-1', { hole: 'H4' }).holes[0].status, 'released');

    // 断连期间班组仍可写实际拧紧：枪缓存 7 笔，超过其保留能力
    await t.controlOp('isolate', 'gun-pro');
    for (let cycle = 2; cycle <= 8; cycle += 1) {
      await t.inject('gun-pro', 'torque',
        { gun: 'gb', boot: 11, cycle, hole: 'H4', peak: 6, deg: 50, phases: [0, 2, 6], profile: 'base' });
    }
    await t.controlOp('connect', 'gun-pro');
    await waitFor(() => t.service.records.some((r) => r.kind === 'torque' && r.cycle === 8), '断连补齐');
    await waitFor(() => t.service.gaps.some((g) => g.device === 'gun-pro' && g.kind === 'history-gap'), '缺口记录');

    // 缺口涉及的螺位列入复验
    const reverify = Object.fromEntries(t.service.rework('wo-1').reverify.map((r) => [r.hole, r.reasons]));
    assert.ok(reverify.H4.some((s) => s.includes('记录缺口')));

    // 缓存装不下的旁路结果已无法补收
    let reception = Object.fromEntries(t.service.reception().map((r) => [r.device, r]));
    assert.equal(reception['gun-pro'].bypassed, 'lost');
    assert.equal(reception['gun-pro'].receivableIn, null);

    // 恢复后查看前后动作及标定出处
    const review = t.service.review('gun-pro');
    assert.equal(review.before.at(-1).cycle, 1);
    assert.ok(review.after.length > 0);
    assert.equal(review.after[0].gun, 'gb');
    assert.equal(review.after[0].boot, 11);
    assert.equal(review.after[0].profile, 'base');

    // 未溢出的断连：旁路结果可在当前代次真正接收
    await t.controlOp('isolate', 'gun-old');
    await t.inject('gun-old', 'torque',
      { gun: 'ga', boot: 7, cycle: 8, hole: 'H2', peak: 6, deg: 48, profile: 'base' });
    await t.controlOp('connect', 'gun-old');
    await waitFor(() => t.service.records.some((r) => r.kind === 'torque' && r.gun === 'ga'), '旧枪补齐');
    reception = Object.fromEntries(t.service.reception().map((r) => [r.device, r]));
    assert.equal(reception['gun-old'].bypassed, 'received');
    assert.equal(reception['gun-old'].receivableIn, 'boot 7');

    // 设备重启后旧代次结果不再可接收
    await t.controlOp('restart', 'gun-old');
    await waitFor(() => t.service.gaps.some((g) => g.device === 'gun-old' && g.kind === 'restart'), '重启记录');
    reception = Object.fromEntries(t.service.reception().map((r) => [r.device, r]));
    assert.equal(reception['gun-old'].bypassed, 'lost');

    // UDP 定位器断连期间的新件号，恢复订阅后补齐
    await t.controlOp('isolate', 'finder');
    await t.advance(20);
    await t.inject('finder', 'scan', { nest: 'n2', piece: 'r9', hole: 'H1', seenAt: 20, quality: 'strong' });
    await t.controlOp('connect', 'finder');
    t.resync();
    await waitFor(() => t.service.records.some((r) => r.kind === 'scan' && r.piece === 'r9'), '新件号补齐');
  } finally {
    await t.close();
  }
});

test('只接合成接触和力矩波形', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(4);
    await t.inject('gun-pro', 'torque',
      { gun: 'gb', boot: 11, cycle: 1, hole: 'H4', peak: 6, deg: 50, phases: [0, 2, 6], profile: 'wild' });
    await t.inject('finder', 'scan',
      { nest: 'n0', piece: 'r7', hole: 'H4', seenAt: 4, quality: 'loud' });
    await waitFor(() => t.service.rejected.length === 2, '拒收记录');
    assert.ok(t.service.rejected[0].reason.includes('非合成力矩波形'));
    assert.ok(t.service.rejected[1].reason.includes('非合成接触'));
    // 台架自身来件（t=2 扫描、t=4 末值）正常受理，注入的非合成件未入档
    assert.equal(t.service.records.length, 2);
    assert.ok(t.service.records.every((r) => r.profile !== 'wild' && r.quality !== 'loud'));
  } finally {
    await t.close();
  }
});

test('恢复后评审决定能否合上外壳', async () => {
  const t = await setup();
  try {
    t.service.createOrder(ORDER);
    await t.advance(18);
    await waitFor(() => t.service.records.length === 6, '来件到齐');

    let decision = t.service.closeDecision('wo-1');
    assert.equal(decision.closeable, false);
    assert.deepEqual(decision.blocking.map((b) => b.hole), ['H2', 'H4']);
    assert.equal(decision.housing.phase, 'held');
    assert.equal(decision.requiresRealSeal, true);
    assert.equal(decision.sealed, false);

    // 夹具直接区分 H2，强定位 + 曲线重拧 H4
    t.service.chooseTrial('wo-1', 19);
    await t.advance(32);
    await t.inject('finish', 'fixture',
      { serial: 'tight-a', place: 'old', status: 'result', trial: 'r7-check', readAt: 32, hole: 'H2', distinguished: true });
    await t.advance(33);
    await t.inject('finder', 'scan', { nest: 'n0', piece: 'r7', hole: 'H4', seenAt: 33, quality: 'strong' });
    await t.advance(34);
    await t.inject('gun-pro', 'torque',
      { gun: 'gb', boot: 11, cycle: 2, hole: 'H4', peak: 6.1, deg: 50, phases: [0, 2, 6.1], profile: 'base' });
    await waitFor(() => t.service.records.some((r) => r.kind === 'torque' && r.cycle === 2), '重拧到达');

    decision = t.service.closeDecision('wo-1');
    assert.equal(decision.closeable, true);
    assert.equal(decision.provenance.H4.gun, 'gb');
    assert.equal(decision.provenance.H4.boot, 11);
    // 相邻孔复验提示仍作为咨询项列出
    assert.ok(decision.reverify.some((r) => r.hole === 'H1'));
  } finally {
    await t.close();
  }
});

test('班长与领用端经联机 API 录入工单并查凭据', async () => {
  const t = await setup();
  const api = createApi(t.service);
  api.listen(0, host);
  await once(api, 'listening');
  const client = await open(api.address().port);
  try {
    client.send({ id: '1', op: 'create-order', ...ORDER });
    assert.equal((await client.read()).ok, true);

    await t.advance(24);
    await waitFor(() => t.service.records.length === 8, '来件到齐');

    client.send({ id: '2', op: 'release', orderId: 'wo-1' });
    const release = await client.read();
    assert.equal(release.ok, true);
    assert.equal(release.result.holes.length, 4);

    client.send({ id: '3', op: 'pickup', orderId: 'wo-1', at: 31 });
    const pickup = await client.read();
    assert.equal(pickup.result.ifOtherFirstDelayedUntil, 53);

    client.send({ id: '4', op: 'trial', orderId: 'wo-1', at: 25 });
    assert.equal((await client.read()).ok, true);
    client.send({ id: '5', op: 'percussion', orderId: 'wo-1', at: 25 });
    const blocked = await client.read();
    assert.equal(blocked.ok, false);
    assert.ok(blocked.error.includes('不得另发敲击试验'));

    client.send({ id: '6', op: 'status' });
    assert.equal((await client.read()).result.orders.length, 1);
  } finally {
    client.close();
    api.close();
    await t.close();
  }
});
