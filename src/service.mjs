import { DeviceLink } from './link.mjs';

// 由台架配置生成服务配置：设备角色与工具世代。
export function defaultConfig(fixture) {
  const devices = {};
  for (const [id] of fixture.devices) {
    devices[id] = {
      role: id.startsWith('gun') ? 'gun' : id === 'finder' ? 'scanner' : 'fixture',
      generation: id === 'gun-old' ? 'legacy' : id === 'gun-pro' ? 'curve' : null,
    };
  }
  return { parameters: fixture.parameters, devices };
}

// 装配返修服务核心：录入工单，接入定位/拧紧/夹具/封口来件，
// 按产品实际采用的工具配置给出可查的放行凭据与返修判定。
export class AssemblyService {
  constructor(config) {
    this.config = config;
    this.parameters = config.parameters;
    this.orders = new Map();
    this.records = []; // 全部已受理观测（按受理顺序）
    this.seq = 0;
    this.lastAt = 0;
    this.duplicates = 0;
    this.torqueIndex = new Map(); // gun|boot|cycle -> record，重复最终报文去重
    this.scanIndex = new Map(); // piece|hole|seenAt -> record
    this.fixtureIndex = new Map(); // serial|readAt|status|trial -> record
    this.closeIndex = new Map(); // item|sequence -> record
    this.attempts = new Map(); // piece|hole -> 真实施作次数
    this.pieces = new Map(); // piece -> { locked, consumed, seals: [] }
    this.fixtures = new Map(); // serial -> { booking, freeAt, place }
    this.gaps = []; // 记录缺口事件（断连补齐缺口 / 设备重启）
    this.rejected = []; // 被拒来件（非合成接触或波形等）
    this.linkStates = new Map(); // device -> { connected, boot, position, lastHistory, ... }
  }

  // ---- 工单 ----

  createOrder({ id, product, piece, holes, tools = {}, profile, prior = {} }) {
    if (this.orders.has(id)) throw new Error(`工单 ${id} 已存在`);
    const prof = this.parameters.profiles[profile];
    if (!prof) throw new Error(`未知合成波形 ${profile}`);
    const holeStates = new Map();
    for (const hole of holes) {
      holeStates.set(hole, {
        id: hole,
        target: { torque: [...prof.torque], angle: [...prof.angle] },
        configuredTool: tools[hole] ?? null,
        observations: [],
        adjacentRisk: null,
        gapFlag: null,
        resetAt: null,
        trialResult: null,
        seed: prior.accepted?.includes(hole) ? 'prior-accepted'
          : prior.suspect?.includes(hole) ? 'prior-suspect' : null,
      });
    }
    const order = {
      id, product, piece, profile,
      holes: [...holes],
      holeStates,
      prior: { accepted: [...(prior.accepted ?? [])], suspect: [...(prior.suspect ?? [])] },
      choice: null,
      closes: [],
      createdAt: this.lastAt,
    };
    this.orders.set(id, order);
    this.pieceState(piece);
    return this.orderSummary(order);
  }

  mustOrder(id) {
    const order = this.orders.get(id);
    if (!order) throw new Error(`未知工单 ${id}`);
    return order;
  }

  orderSummary(order) {
    return {
      id: order.id,
      product: order.product,
      piece: order.piece,
      holes: order.holes.map((hole) => ({ hole, status: this.holeStatus(order, hole).status })),
      choice: order.choice,
      createdAt: order.createdAt,
    };
  }

  pieceState(piece) {
    if (!this.pieces.has(piece)) this.pieces.set(piece, { locked: false, consumed: false, seals: [] });
    return this.pieces.get(piece);
  }

  // ---- 来件接入 ----

  ingest(message) {
    this.lastAt = Math.max(this.lastAt, message.at ?? 0);
    const link = this.linkStates.get(message.device) ?? {};
    link.connected = true;
    link.boot = message.boot;
    link.position = Math.max(link.position ?? 0, message.position ?? 0);
    this.linkStates.set(message.device, link);
    switch (message.kind) {
      case 'torque': return this.onTorque(message);
      case 'scan': return this.onScan(message);
      case 'fixture': return this.onFixture(message);
      case 'close': return this.onClose(message);
      default:
        this.rejected.push({ kind: message.kind, at: message.at, reason: '未知来件类型' });
        return { rejected: true };
    }
  }

  onScan(message) {
    const { at, device, boot, body } = message;
    if (!['weak', 'strong'].includes(body.quality)) {
      this.rejected.push({ kind: 'scan', at, reason: '非合成接触' });
      return { rejected: true };
    }
    const key = `${body.piece}|${body.hole}|${body.seenAt}`;
    if (this.scanIndex.has(key)) {
      this.duplicates += 1;
      return { duplicate: true };
    }
    const record = {
      seq: ++this.seq, kind: 'scan', at, device, boot, position: message.position,
      piece: body.piece, hole: body.hole, nest: body.nest, quality: body.quality, seenAt: body.seenAt,
    };
    this.scanIndex.set(key, record);
    this.records.push(record);
    return { record };
  }

  onTorque(message) {
    const { at, device, boot, body } = message;
    const key = `${body.gun}|${boot}|${body.cycle}`;
    if (this.torqueIndex.has(key)) {
      this.duplicates += 1; // 补到的重复最终报文不再消耗新螺位
      return { duplicate: true, key };
    }
    const profile = this.parameters.profiles[body.profile];
    if (!profile) {
      this.rejected.push({ kind: 'torque', at, reason: `非合成力矩波形 ${body.profile}` });
      return { rejected: true };
    }
    const scan = this.latestScan(body.hole, at);
    const record = {
      seq: ++this.seq, kind: 'torque', at, device, boot, position: message.position,
      gun: body.gun,
      generation: this.config.devices[device]?.generation ?? 'unknown',
      cycle: body.cycle, hole: body.hole, peak: body.peak, deg: body.deg,
      phases: body.phases ?? null, profile: body.profile,
      station: scan?.nest ?? null, piece: scan?.piece ?? null, scanQuality: scan?.quality ?? null,
    };
    // 仅末值通过的旧枪不会宣布实际拧到哪个孔；新枪曲线宣布实际孔位。
    record.certain = record.generation === 'curve';
    record.pass = body.peak >= profile.torque[0] && body.peak <= profile.torque[1]
      && body.deg >= profile.angle[0] && body.deg <= profile.angle[1];
    this.torqueIndex.set(key, record);
    this.records.push(record);
    if (record.piece != null) {
      const aKey = `${record.piece}|${body.hole}`;
      const attempts = (this.attempts.get(aKey) ?? 0) + 1;
      this.attempts.set(aKey, attempts);
      record.attempt = attempts;
      record.overLimit = attempts > profile.maxActions; // 铝件超次数，只许换新试样
    }
    const order = this.orderFor(record.piece, body.hole);
    record.orderId = order?.id ?? null;
    if (!order) {
      record.note = '无匹配工单';
      return { record };
    }
    const st = order.holeStates.get(body.hole);
    record.target = st.target;
    record.toolMatch = !st.configuredTool || st.configuredTool === device;
    // 替件代换到同一螺位后使用各自有效的枪标定。
    const substitute = record.piece != null && record.piece === this.parameters.replacementEligible?.id;
    record.solid = record.pass && !record.overLimit
      && (record.toolMatch || substitute)
      && record.scanQuality !== 'weak'
      && (record.certain || record.scanQuality === 'strong');
    st.observations.push(record);
    if (!record.certain) {
      // 旧枪末值可能落在相邻孔：邻孔列入复验。
      for (const near of this.neighbors(order, body.hole)) {
        order.holeStates.get(near).adjacentRisk = { from: body.hole, at };
      }
    }
    return { record };
  }

  onFixture(message) {
    const { at, device, boot, body } = message;
    const key = `${body.serial}|${body.readAt}|${body.status}|${body.trial}`;
    if (this.fixtureIndex.has(key)) {
      this.duplicates += 1;
      return { duplicate: true };
    }
    const record = {
      seq: ++this.seq, kind: 'fixture', at, device, boot, position: message.position,
      serial: body.serial, place: body.place, status: body.status, trial: body.trial,
      readAt: body.readAt, hole: body.hole ?? null, distinguished: body.distinguished ?? null,
    };
    this.fixtureIndex.set(key, record);
    this.records.push(record);
    const fx = this.fixtures.get(body.serial) ?? { serial: body.serial, booking: null, freeAt: null, place: null };
    if (body.status === 'requested') fx.booking = { trial: body.trial, requestedAt: body.readAt, place: body.place };
    if (body.status === 'free') fx.freeAt = body.readAt;
    fx.place = body.place;
    this.fixtures.set(body.serial, fx);
    if (body.status === 'result' && body.hole) this.applyTrialResult(record);
    return { record };
  }

  applyTrialResult(record) {
    for (const order of this.orders.values()) {
      if (!order.holes.includes(record.hole)) continue;
      order.holeStates.get(record.hole).trialResult = {
        at: record.readAt,
        distinguished: record.distinguished === true,
        trial: record.trial,
      };
    }
  }

  onClose(message) {
    const { at, device, boot, body } = message;
    const key = `${body.item}|${body.sequence}`;
    if (this.closeIndex.has(key)) {
      this.duplicates += 1;
      return { duplicate: true };
    }
    const record = {
      seq: ++this.seq, kind: 'close', at, device, boot, position: message.position,
      item: body.item, worker: body.worker, sequence: body.sequence, phase: body.phase,
    };
    this.closeIndex.set(key, record);
    this.records.push(record);
    for (const order of this.orders.values()) {
      if (order.piece === body.item) order.closes.push(record);
    }
    return { record };
  }

  latestScan(hole, at) {
    let best = null;
    for (const record of this.scanIndex.values()) {
      if (record.hole === hole && record.seenAt <= at && (!best || record.seenAt > best.seenAt)) best = record;
    }
    return best;
  }

  orderFor(piece, hole) {
    let fallback = null;
    for (const order of this.orders.values()) {
      if (!order.holes.includes(hole)) continue;
      if (order.piece === piece) return order;
      if (piece != null && piece === this.parameters.replacementEligible?.id
        && order.choice?.path === 'swap') return order;
      fallback ??= order;
    }
    return piece == null ? fallback : null;
  }

  neighbors(order, hole) {
    const index = order.holes.indexOf(hole);
    const out = [];
    if (index > 0) out.push(order.holes[index - 1]);
    if (index >= 0 && index < order.holes.length - 1) out.push(order.holes[index + 1]);
    return out;
  }

  // ---- 判定 ----

  holeStatus(order, hole) {
    const st = order.holeStates.get(hole);
    const profile = this.parameters.profiles[order.profile];
    const sub = this.parameters.replacementEligible;
    const resetAt = st.resetAt ?? -1;
    const fresh = st.observations.filter((o) => o.at > resetAt);
    const history = st.observations.filter((o) => o.at <= resetAt);
    const rep = this.replacementEvidence(order, hole);
    // 换件后原件观测转为历史；替件证据经 replacement 单独给出。
    const own = st.observations.filter((o) => o.piece !== sub?.id);
    if (rep?.complete) return { status: 'replaced', fresh: [], history: own, replacement: rep };
    const swapped = order.choice?.path === 'swap' && sub?.supportedHoles.includes(hole);
    if (swapped) return { status: 'awaiting-replacement', fresh: [], history: own, replacement: rep };
    const attempts = this.attempts.get(`${order.piece}|${hole}`) ?? 0;
    if (attempts > profile.maxActions) return { status: 'replacement-only', fresh, history };
    if (st.trialResult?.distinguished && st.trialResult.at > resetAt) {
      return { status: 'released', fresh, history, via: 'fixture-trial' };
    }
    const solid = fresh.filter((o) => o.solid);
    if (solid.length) return { status: 'released', fresh, history, via: 'observation' };
    if (fresh.length || st.seed === 'prior-suspect') return { status: 'suspect', fresh, history };
    if (st.seed === 'prior-accepted') return { status: 'released', fresh, history, via: 'prior-independent' };
    return { status: 'pending', fresh, history };
  }

  replacementEvidence(order, hole) {
    const sub = this.parameters.replacementEligible;
    if (!sub || !sub.supportedHoles.includes(hole)) return null;
    const scan = [...this.scanIndex.values()]
      .find((r) => r.piece === sub.id && r.hole === hole && r.quality === 'strong');
    const since = order.choice?.at ?? 0;
    const torque = this.records.find((r) => r.kind === 'torque' && r.orderId === order.id
      && r.hole === hole && r.piece === sub.id && r.solid && r.at >= since);
    const verifiedAt = torque ? torque.at + sub.verifiedWorkMinutes : null;
    return {
      scan: scan ?? null,
      torque: torque ?? null,
      verifiedAt,
      complete: Boolean(scan && torque && this.lastAt >= verifiedAt),
    };
  }

  reverify(order) {
    const map = new Map();
    const add = (hole, reason) => {
      if (!map.has(hole)) map.set(hole, []);
      map.get(hole).push(reason);
    };
    for (const hole of order.holes) {
      const st = order.holeStates.get(hole);
      const s = this.holeStatus(order, hole);
      if (s.status === 'suspect') add(hole, s.fresh.length ? '孔位归属或定位未证实' : '历史存疑未复验');
      if (s.status === 'replacement-only') add(hole, '超过正常次数，只许换新试样');
      if (s.status === 'awaiting-replacement') add(hole, '待替件实际扫描与力矩');
      if (st.adjacentRisk && s.status !== 'replaced'
        && !st.observations.some((o) => o.solid && o.at > st.adjacentRisk.at)) {
        add(hole, `相邻孔 ${st.adjacentRisk.from} 可能卷入`);
      }
      if (st.gapFlag && s.status !== 'replaced' && !st.trialResult?.distinguished) {
        add(hole, '记录缺口，需复验');
      }
    }
    return [...map.entries()].map(([hole, reasons]) => ({ hole, reasons }));
  }

  // ---- 放行凭据（可查） ----

  release(orderId, filter = {}) {
    const order = this.mustOrder(orderId);
    const { hole, after, before } = filter;
    const inRange = (o) => (after == null || o.at >= after) && (before == null || o.at <= before);
    const holes = (hole ? [hole] : order.holes).map((h) => {
      const st = order.holeStates.get(h);
      const s = this.holeStatus(order, h);
      return {
        hole: h,
        status: s.status,
        configuredTool: st.configuredTool,
        target: st.target,
        attempts: this.attempts.get(`${order.piece}|${h}`) ?? 0,
        maxActions: this.parameters.profiles[order.profile].maxActions,
        evidence: s.fresh.filter(inRange).map((o) => this.provenance(o)),
        history: s.history.filter(inRange)
          .map((o) => ({ ...this.provenance(o), note: '永久变形参考，不作放行依据' })),
        trial: st.trialResult,
        replacement: s.replacement?.complete ? {
          piece: this.parameters.replacementEligible.id,
          verifiedAt: s.replacement.verifiedAt,
          scan: s.replacement.scan ? this.provenance(s.replacement.scan) : null,
          torque: s.replacement.torque ? this.provenance(s.replacement.torque) : null,
        } : null,
      };
    });
    const lastClose = this.latestClose(order);
    return {
      order: order.id,
      product: order.product,
      piece: order.piece,
      generatedAt: this.lastAt,
      holes,
      reverify: this.reverify(order),
      sealed: lastClose ? ['sealed', 'closed'].includes(lastClose.phase) : false,
    };
  }

  provenance(o) {
    if (o.kind === 'torque') {
      return {
        seq: o.seq, at: o.at, station: o.station, piece: o.piece,
        gun: o.gun, device: o.device, generation: o.generation,
        boot: o.boot, cycle: o.cycle, peak: o.peak, deg: o.deg,
        curve: o.phases != null, profile: o.profile,
        pass: o.pass, solid: o.solid, toolMatch: o.toolMatch ?? null,
        scanQuality: o.scanQuality, overLimit: o.overLimit ?? false, target: o.target ?? null,
      };
    }
    if (o.kind === 'scan') {
      return { seq: o.seq, at: o.at, nest: o.nest, piece: o.piece, hole: o.hole, quality: o.quality };
    }
    if (o.kind === 'fixture') {
      return { seq: o.seq, at: o.at, serial: o.serial, place: o.place, status: o.status, trial: o.trial };
    }
    return { seq: o.seq, at: o.at, item: o.item, worker: o.worker, phase: o.phase };
  }

  // ---- 返修：夹具与换件 ----

  fixturePlan(order) {
    const p = this.parameters.shared;
    const fx = [...this.fixtures.values()][0];
    const piece = this.pieceState(order.piece);
    const available = !piece.locked && !piece.consumed;
    if (!fx) return { available, reason: '夹具状态未知' };
    const [w0, w1] = p.window;
    const weStart = Math.max(fx.freeAt ?? w0, w0);
    const weFirst = { start: weStart, resultAt: weStart + p.probeOldMin, handbackAt: weStart + p.probeOldMin + p.returnMin };
    weFirst.withinWindow = weFirst.resultAt <= w1;
    let afterOther = null;
    if (fx.booking) {
      const otherStart = Math.max(fx.booking.requestedAt, w0);
      const otherEnd = otherStart + p.probeLaterMin + p.returnMin;
      afterOther = { start: otherEnd, resultAt: otherEnd + p.probeOldMin };
      afterOther.withinWindow = afterOther.resultAt <= w1;
    }
    return {
      serial: fx.serial,
      available,
      locked: piece.locked,
      consumed: piece.consumed,
      window: p.window,
      booking: fx.booking,
      weFirst,
      afterOther,
      note: '夹具试验保留原件序列与连续装配证据',
    };
  }

  swapPlan(order) {
    const sub = this.parameters.replacementEligible;
    const s = this.parameters.substitute;
    const scanned = [...this.scanIndex.values()].some((r) => r.piece === sub.id);
    const holes = {};
    for (const h of sub.supportedHoles) {
      holes[h] = this.replacementEvidence(order, h)?.complete ? 'replaced' : 'pending';
    }
    return {
      piece: sub.id,
      supportedHoles: sub.supportedHoles,
      stageAt: s.ready,
      swapMin: s.swapMin,
      verifyMin: sub.verifiedWorkMinutes,
      readyAt: s.ready + s.swapMin + sub.verifiedWorkMinutes,
      scanned,
      holes,
      requires: ['替件实际扫描', '替件实际力矩', '封存原受疑件'],
    };
  }

  rework(orderId) {
    const order = this.mustOrder(orderId);
    return {
      order: order.id,
      suspect: order.holes.filter((h) => this.holeStatus(order, h).status === 'suspect'),
      reverify: this.reverify(order),
      choice: order.choice,
      original: this.pieceState(order.piece),
      fixture: this.fixturePlan(order),
      swap: this.swapPlan(order),
    };
  }

  chooseTrial(orderId, at = this.lastAt) {
    const order = this.mustOrder(orderId);
    const piece = this.pieceState(order.piece);
    if (piece.locked) throw new Error('原受疑件已封存，不能再上夹具试验');
    if (piece.consumed) throw new Error('原件已被用掉，不能再上夹具试验');
    order.choice = { path: 'trial', at };
    return this.fixturePlan(order);
  }

  chooseSwap(orderId, at = this.lastAt) {
    const order = this.mustOrder(orderId);
    if (!this.parameters.replacementEligible) throw new Error('无可用替件配置');
    const piece = this.pieceState(order.piece);
    if (piece.consumed) throw new Error('原件已被用掉，无法换件');
    if (!piece.locked) {
      piece.locked = true; // 锁住原受疑件，保留真实施作次数与封存事件
      piece.seals.push({ at, kind: 'lock-suspect', piece: order.piece });
    }
    order.choice = { path: 'swap', at };
    return this.swapPlan(order);
  }

  percussion(orderId, at = this.lastAt) {
    const order = this.mustOrder(orderId);
    if (order.choice?.path === 'trial') throw new Error('原件夹具试验在先，不得另发敲击试验');
    const piece = this.pieceState(order.piece);
    if (piece.locked) throw new Error('原受疑件已封存，不得另发敲击试验');
    piece.consumed = true; // 敲击试验用掉原件
    piece.seals.push({ at, kind: 'percussion-consumed', piece: order.piece });
    return { consumed: true, at };
  }

  // 拆装以后，旧曲线只解释第一次留下的永久变形范围，放行需新的一次实拧。
  disassemble(orderId, at, holes = null) {
    const order = this.mustOrder(orderId);
    for (const h of holes ?? order.holes) order.holeStates.get(h).resetAt = at;
    return this.orderSummary(order);
  }

  // ---- 客户领取 ----

  pickup(orderId, at = this.lastAt) {
    const order = this.mustOrder(orderId);
    const fixture = this.fixturePlan(order);
    const swap = this.swapPlan(order);
    const usableNow = order.holes.filter((h) => {
      const st = order.holeStates.get(h);
      const s = this.holeStatus(order, h);
      if (s.status === 'replaced') return true;
      if (s.status !== 'released') return false;
      const live = st.observations.some((o) => o.solid && o.at <= at && o.at > (st.resetAt ?? -1));
      const trialed = st.trialResult?.distinguished && st.trialResult.at <= at;
      return live || trialed;
    });
    return {
      order: order.id,
      at,
      firstInquiryAt: this.parameters.prior?.customerAt ?? null,
      delivered: order.prior.accepted.filter((h) => this.holeStatus(order, h).status === 'released'),
      usableNow,
      reverify: this.reverify(order),
      partialAllowed: this.parameters.mountProbe?.backlogAcceptsPartial ?? false,
      ifWeFirst: fixture.weFirst ?? null,
      ifOtherFirstDelayedUntil: fixture.afterOther?.resultAt ?? null,
      ifOtherFirstWithinWindow: fixture.afterOther?.withinWindow ?? null,
      swapReadyAt: swap.readyAt,
      swapFeasible: swap.scanned,
    };
  }

  // ---- 断连恢复：评审、接收性与合壳 ----

  noteLinkState(device, state) {
    const st = this.linkStates.get(device) ?? {};
    if (state.connected === false) {
      st.connected = false;
      st.lastDisconnect = { cursor: st.position ?? 0, at: this.lastAt };
    }
    if (state.connected === true) st.connected = true;
    if (state.boot != null) st.boot = state.boot;
    if (state.rebooted) {
      st.rebooted = true;
      this.gaps.push({ device, kind: 'restart', at: this.lastAt });
      this.flagGap(device, 0);
    }
    if (state.history) {
      st.lastHistory = state.history;
      if (state.history.gap) {
        this.gaps.push({ device, kind: 'history-gap', at: this.lastAt });
        this.flagGap(device, st.position ?? 0);
      }
    }
    this.linkStates.set(device, st);
  }

  flagGap(device, cursor) {
    for (const order of this.orders.values()) {
      for (const [, st] of order.holeStates) {
        if (st.observations.some((o) => o.device === device)) {
          st.gapFlag = { device, cursor, at: this.lastAt };
        }
      }
    }
  }

  review(device) {
    const st = this.linkStates.get(device) ?? {};
    const records = this.records.filter((r) => r.device === device);
    const cursor = st.lastDisconnect?.cursor;
    return {
      device,
      connected: st.connected ?? false,
      boot: st.boot ?? null,
      gaps: this.gaps.filter((g) => g.device === device),
      before: cursor == null ? [] : records.filter((r) => r.position <= cursor).slice(-3).map((r) => this.provenance(r)),
      after: cursor == null
        ? records.slice(0, 3).map((r) => this.provenance(r))
        : records.filter((r) => r.position > cursor).slice(0, 3).map((r) => this.provenance(r)),
    };
  }

  reception() {
    return [...this.linkStates.entries()].map(([device, st]) => {
      const lost = Boolean(st.lastHistory?.gap || st.rebooted);
      return {
        device,
        connected: st.connected ?? false,
        boot: st.boot ?? null,
        position: st.position ?? 0,
        bypassed: lost ? 'lost' : st.connected ? 'received' : 'pending',
        receivableIn: lost ? null : `boot ${st.boot}`,
        note: lost
          ? '旁路的返修结果已无法在后续接收，须重作'
          : st.connected ? '旁路结果已在当前代次真正接收' : '待恢复后于当前代次补齐',
      };
    });
  }

  closeDecision(orderId) {
    const order = this.mustOrder(orderId);
    const blocking = [];
    const provenance = {};
    for (const h of order.holes) {
      const s = this.holeStatus(order, h);
      if (s.status !== 'released' && s.status !== 'replaced') blocking.push({ hole: h, status: s.status });
      const st = order.holeStates.get(h);
      const last = [...st.observations].reverse().find((o) => o.solid) ?? st.observations.at(-1);
      if (last) provenance[h] = { gun: last.gun, boot: last.boot, profile: last.profile, at: last.at };
    }
    const lastClose = this.latestClose(order);
    const devices = [...new Set(this.gaps.map((g) => g.device))];
    return {
      order: order.id,
      closeable: blocking.length === 0,
      blocking,
      reverify: this.reverify(order),
      housing: lastClose ? { phase: lastClose.phase, at: lastClose.at, worker: lastClose.worker } : null,
      requiresRealSeal: this.parameters.existing?.requiresRealSeal ?? false,
      sealed: lastClose ? ['sealed', 'closed'].includes(lastClose.phase) : false,
      provenance,
      reviews: Object.fromEntries(devices.map((d) => [d, this.review(d)])),
      reception: this.reception(),
    };
  }

  latestClose(order) {
    return order.closes.length ? order.closes[order.closes.length - 1] : null;
  }

  status() {
    return {
      links: Object.fromEntries([...this.linkStates.entries()].map(([d, s]) => [d, {
        connected: s.connected ?? false,
        boot: s.boot ?? null,
        position: s.position ?? 0,
        lastHistory: s.lastHistory ?? null,
      }])),
      gaps: this.gaps,
      duplicates: this.duplicates,
      rejected: this.rejected,
      orders: [...this.orders.values()].map((o) => this.orderSummary(o)),
    };
  }
}

// 连接全部现场替身并返回运行句柄。
export async function connectService(config, addresses, options = {}) {
  const service = new AssemblyService(config);
  const links = Object.entries(addresses.devices).map(([id, info]) => new DeviceLink({
    id,
    mode: info.mode,
    port: info.port,
    reconnectMs: options.reconnectMs ?? 30,
    onEvent: (message) => service.ingest(message),
    onState: (state) => service.noteLinkState(id, state),
  }));
  for (const link of links) link.start();
  await new Promise((done) => setTimeout(done, options.settleMs ?? 60));
  return {
    service,
    links,
    resync: () => links.forEach((link) => link.resync()),
    close: () => links.forEach((link) => link.close()),
  };
}
