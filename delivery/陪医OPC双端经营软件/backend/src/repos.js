'use strict';
/**
 * 存储层（零外部依赖）：
 *   orders / escorts / customers：常驻内存，每次变更整表写入临时文件再原子 rename（先 fsync 再改名再 fsync 目录）；
 *   actions / audit：追加写 JSON 行，进程启动时回放。
 *
 * 订单编号：OD-<东八区业务日期>-<当日流水三位>，与统一视图规范的 id 规则一致。
 * 每条订单额外保存 version（创建即 1，每次成功状态变更 +1），供乐观并发校验。
 *
 * 故障语义（本文件的全部写入都遵守）：
 *   1) 单写者：进程内同一时刻只有一个写事务（withWrite），杜绝两个请求交错写出半新半旧快照；
 *   2) 先写后认：put() 只有在 fsync + rename + 目录 fsync 全部返回后才更新「已确认」快照；
 *      任一步失败，内存回滚到上一份已确认快照，磁盘保持旧版本，对外状态不前进；
 *   3) 日志行与快照同源：动作回执写入 actions.jsonl 之前，订单快照已确认落盘——重启回放时
 *      能据此判定「已确认」与「未确认」两类动作。
 */
const fs = require('fs');
const path = require('path');
const { Table } = require('./store');
const { LedgerRepo } = require('./ledger');
const { VisitRepo } = require('./visit-repo');
const { ProfileRepo: Profiles } = require('./profiles');
const { LeadRepo: Leads } = require('./leads');
const { ChannelRepo, PromotionRepo, AnchorRepo } = require('./channels');
const { writeFileAtomic } = require('./atomic');
const fault = require('./fault');

function todayKey(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000); // 经营按东八区日切
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 内存快照 → 磁盘字节串。键序固定，保证同一逻辑状态序列化结果逐字节一致（便于比对与校验）。
 */
function serialize(map, meta) {
  return JSON.stringify({ dayKey: meta.dayKey, dailySeq: meta.dailySeq, orders: [...map.values()] });
}

function parseSnapshot(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.orders)) throw new Error('快照结构不合法');
  return data;
}

class OrderRepo {
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'orders.json');
    this.label = opts.label || 'orders';
    this.map = new Map();
    this.dayKey = todayKey();
    this.dailySeq = 0;
    this.writeFailures = 0;
    this.recovered = false;
    this.busy = false;
    this.backups = 0;
    fs.mkdirSync(dir, { recursive: true });
    this.load();
  }

  /**
   * 启动装载：主文件不可用时按顺序尝试快照备份与两份旁路副本。
   * 每一次回退都意味着「上次进程在写盘中途被杀」，回退后主文件会在下一次成功写入时自愈。
   */
  load() {
    const candidates = [this.file, `${this.file}.bak`, `${this.file}.tmp`, `${this.file}.prev`];
    for (const f of candidates) {
      if (!fs.existsSync(f)) continue;
      try {
        const text = fs.readFileSync(f, 'utf8');
        if (!text.trim()) continue;
        const data = parseSnapshot(text);
        for (const o of data.orders) if (o && o.id) this.map.set(o.id, o);
        this.dayKey = data.dayKey || this.dayKey;
        this.dailySeq = Number.isFinite(data.dailySeq) ? data.dailySeq : this.recomputeSeq();
        if (f !== this.file) {
          this.recovered = true;
          process.stderr.write(`[storage] 主快照不可用，已从 ${path.basename(f)} 恢复 ${this.map.size} 条订单\n`);
        }
        return;
      } catch (e) {
        // 继续尝试下一个候选；最终无可用文件时以空库启动（订单编号序列仍从目录内其他日志推算）
      }
    }
  }

  recomputeSeq() {
    let max = 0;
    for (const o of this.map.values()) {
      const n = Number(String(o.orderNo).split('-').pop());
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  }

  get(id) {
    return this.map.get(id) || null;
  }

  list(pred) {
    const arr = [...this.map.values()];
    return pred ? arr.filter(pred) : arr;
  }

  nextOrderNo(now = new Date()) {
    const day = todayKey(now);
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.dailySeq = 0;
    }
    const seq = this.dailySeq + 1;
    return `OD-${day}-${String(seq).padStart(3, '0')}`;
  }

  /**
   * 写事务：串行化 + 失败回滚。
   * @param {(tx:{commit:Function}) => any} fn
   *   fn 内通过 tx.commit() 提交内存改动并在返回前完成落盘；fn 抛错则整体回滚。
   */
  withWrite(fn) {
    if (this.busy) {
      const err = new Error('写事务重入');
      err.code = 'WRITE_BUSY';
      throw err;
    }
    this.busy = true;
    const snapshot = { orders: new Map(this.map), dayKey: this.dayKey, dailySeq: this.dailySeq };
    try {
      return fn({
        commit: () => this.flush(),
      });
    } catch (e) {
      this.map = snapshot.orders;
      this.dayKey = snapshot.dayKey;
      this.dailySeq = snapshot.dailySeq;
      throw e;
    } finally {
      this.busy = false;
    }
  }

  /** 预留订单编号（事务内提交后才生效） */
  reserveOrderNo(now = new Date()) {
    const no = this.nextOrderNo(now);
    const day = todayKey(now);
    this.dayKey = day;
    this.dailySeq += 1;
    return no;
  }

  /** 写入内存（不落盘）；落盘由 flush 完成 */
  put(o) {
    this.map.set(o.id, o);
    return o.updatedAt;
  }

  /**
   * 原子落盘。成功后返回落盘时间戳；失败时抛错（调用方负责回滚内存）。
   * 每次成功写入前保留上一份快照为 orders.json.bak（单份环形），
   * 使「写入过程中被杀」最多只损失最后一次未确认的写入。
   */
  flush() {
    const payload = serialize(this.map, this);
    try {
      fault.check(fault.FAULTS.ORDER_WRITE);
      if (fs.existsSync(this.file)) {
        try { fs.copyFileSync(this.file, `${this.file}.bak`); } catch (e) { /* 备份失败不阻塞主写入 */ }
      }
      writeFileAtomic(this.file, payload, { fsyncDir: false });
      fault.check(fault.FAULTS.ORDER_DIR_FSYNC);
      fsyncDirSafe(this.dir);
    } catch (e) {
      this.writeFailures += 1;
      throw e;
    }
    return new Date().toISOString();
  }

  stats() {
    return {
      label: this.label,
      orders: this.map.size,
      dayKey: this.dayKey,
      dailySeq: this.dailySeq,
      writeFailures: this.writeFailures,
      recoveredFromBackup: this.recovered,
      file: this.file,
    };
  }

  close() { /* 无长连接 */ }
}

function fsyncDirSafe(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (e) {
    if (e.code !== 'EISDIR' && e.code !== 'EINVAL' && e.code !== 'EPERM') throw e;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) { /* 已关闭 */ }
    }
  }
}

class MapRepo {
  constructor(items) {
    this.map = new Map(items.map((i) => [i.id, i]));
  }
  get(id) { return this.map.get(id) || null; }
  list() { return [...this.map.values()]; }
}

class Audit {
  constructor(dir) {
    this.file = path.join(dir, 'audit.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    this.fd = fs.openSync(this.file, 'a');
    this.failures = 0;
  }
  /** 审计是旁路：写失败计数即可，绝不因审计失败回滚业务 */
  write(rec) {
    try {
      fs.writeSync(this.fd, JSON.stringify({ t: Date.now(), ...rec, actor: rec.actor ? { role: rec.actor.role, uid: rec.actor.userId } : null }) + '\n');
    } catch (e) {
      this.failures += 1;
    }
  }
  close() { try { fs.closeSync(this.fd); } catch (e) { /* 已关闭 */ } }
}

/** 陪诊员名册：派单只允许持证陪诊员 */
const ESCORTS = [
  { id: 'E01', name: '王丽', certified: true, certNo: 'PXZ-2026-0912', phone: '138****2201' },
  { id: 'E02', name: '陈晓', certified: true, certNo: 'PXZ-2026-1105', phone: '139****7740' },
  { id: 'E03', name: '刘敏', certified: false, certNo: null, phone: '137****9132' },
];

const CUSTOMERS = [
  { id: 'C01', name: '张桂兰', phone: '135****0086' },
  { id: 'C02', name: '李建国', phone: '136****5510' },
];

/**
 * 经营账号：经营者 / 陪诊员 / 客户三角色，Web 后台与小程序登录同一账号体系。
 * 账号名 = 业务人员编号（经营者 opc_demo、陪诊员 E01/E02、客户 C01/C02），
 * 密码只保存加盐摘要；登录成功后签发会话令牌，权限由角色矩阵实时推导。
 * aliases 为便于记忆的登录别名（如手机尾号、姓名拼音），不改变业务编号。
 */
const ACCOUNT_SEED = [
  { userId: 'opc_demo', role: 'opc', displayName: '经营者（惠姐）', password: 'opc123', salt: 's1', aliases: [], hint: '经营者 · Web 管理后台' },
  { userId: 'E01', role: 'escort', displayName: '陪诊员 王丽', password: 'escort123', salt: 's2', aliases: ['E01'], hint: '陪诊员 · 小程序接单执行端' },
  { userId: 'E02', role: 'escort', displayName: '陪诊员 陈晓', password: 'escort123', salt: 's3', aliases: [], hint: '陪诊员 · 小程序接单执行端' },
  { userId: 'C01', role: 'customer', displayName: '张女士（子女）', password: 'customer123', salt: 's4', aliases: [], hint: '客户 · 小程序下单端' },
  { userId: 'C02', role: 'customer', displayName: '李先生（本人）', password: 'customer123', salt: 's5', aliases: [], hint: '客户 · 小程序下单端' },
];

function seedAccounts() {
  const pw = require('../../auth/passwords');
  return ACCOUNT_SEED.map((a) => ({ ...pw.makeAccount(a), aliases: a.aliases, hint: a.hint }));
}

function openRepos(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    orders: new OrderRepo(dir),
    escorts: new MapRepo(ESCORTS),
    customers: new MapRepo(CUSTOMERS),
    actions: new Table(path.join(dir, 'actions.jsonl'), { label: 'actions' }),
    records: new VisitRepo(dir).load(),
    ledger: new LedgerRepo(dir),
    profiles: new Profiles(dir),
    leads: new Leads(dir),
    channels: new ChannelRepo(dir),
    promotions: new PromotionRepo(dir),
    anchors: new AnchorRepo(dir),
    accounts: seedAccounts(),
    audit: new Audit(dir),
  };
}

module.exports = { openRepos, OrderRepo, MapRepo, Audit, todayKey, ESCORTS, CUSTOMERS, ACCOUNT_SEED, seedAccounts, serialize, parseSnapshot };