import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.ts';

/* 支付渠道边界（薄薄一层）。
 *
 * 这一轮只实现本地模拟渠道：不联网、不用任何商户凭据、不做分账与退款。
 * 真正的渠道适配器要实现同一个接口 —— 只负责「问渠道要一个结果」，
 * 不碰订单表、不碰流水表；持久化与状态推进都在 repo 里。
 *
 * charge 与 query 是两件事：charge 才可能扣款，query 只问既有那笔的结论。
 * 「确认中」的订单再被提交时只能 query，不能 charge —— 否则就是重复扣款。
 */

export type MockOutcome = 'success' | 'failure' | 'pending';

export interface ChargeIntent {
  orderNo: string;
  /** 来自订单快照的分值，不是菜单现价 */
  amountCents: number;
  /** 本次尝试的幂等键，渠道流水号可以据此派生 */
  attemptToken: string;
  /** 仅本地模拟渠道使用：让演示能稳定复现「失败」与「结果未知」 */
  simulate?: MockOutcome;
}

export type ChargeResult =
  | { kind: 'succeeded'; gatewayRef: string }
  | { kind: 'failed'; code: string; message: string;
      /** 渠道侧可核实：存在这笔扣款的受理记录证明它失败。
       *  只有这种失败才允许解除「确认中」。查询给的失败如果没有这层凭据
       *  （proven=false，例如渠道只在途回话、没有受理记录），业务侧只能当
       *  「结果未知」处理 —— 原扣款仍可能成功，不能据此放行取消。 */
      proven?: boolean }
  | { kind: 'pending'; gatewayRef: string };

/** 查询既有支付的结果：不产生新扣款，只问渠道「那一笔到底成没成」 */
export interface PaymentGateway {
  readonly name: string;
  charge(intent: ChargeIntent): Promise<ChargeResult>;
  query(intent: ChargeIntent): Promise<ChargeResult>;
}

/* ---------------- 本地模拟渠道的支付受理台账（跨重启） ----------------
 *
 * 与退款侧（#28 修复）同一课：查询不许凭接口回话下结论，要看渠道自己
 * 落过的受理记录。不记账的后果实测出现过（#39 验收退回）：
 *   原扣款仍在途 → 查询先返回失败 → 学生按未支付取消 → 原扣款随后成功，
 *   最终「订单已取消 + 收款 2500 + 无退款」。
 * 现在渠道按 attemptToken 留受理记录：
 *   charge 同一 token 只受理一次（重放回同一结论，requests 计数）
 *   query 只有读到可核实记录才给明确结论（succeeded/failed，proven=true）；
 *     记录停在受理中、记录不存在、台账读不出 —— 一律「结果未知」（pending），
 *     绝不当失败。记录停在受理中时，查询的 simulate 可以推进它
 *     （演示里「核对原支付」的入口），推进结果同样落台账、跨重启可查。
 */

export interface MockPayRecord {
  attemptToken: string;
  orderNo: string;
  amountCents: number;
  /** 渠道侧状态：受理后 pending / succeeded / failed */
  status: 'pending' | 'succeeded' | 'failed';
  gatewayRef: string;
  /** 这个尝试被「发起扣款」调用的次数 */
  requests: number;
  failureCode: string | null;
  failureMessage: string | null;
  acceptedAt: string;
  updatedAt: string;
}

/** 支付台账路径：默认跟着退款台账走（同一目录），测试隔离只需设 MOCK_REFUND_STORE */
export function mockPayStorePath(): string {
  const override = (process.env.MOCK_PAY_STORE || '').trim();
  if (override) return override;
  return path.join(path.dirname(mockRefundStorePath()), 'mock-payments.json');
}

function mockPayRecordsAll(): Record<string, MockPayRecord> | null {
  const read = readLedgerAt(mockPayStorePath());
  return read.state === 'ok' ? read.store.records : null;
}

/** 演示与验收用：读全部支付受理记录（台账不可读时返回空数组） */
export function mockPayRecords(): MockPayRecord[] {
  const all = mockPayRecordsAll();
  if (!all) return [];
  return Object.keys(all).sort().map(k => all[k]);
}

const toPayResult = (r: MockPayRecord): ChargeResult => {
  if (r.status === 'failed') {
    return {
      kind: 'failed', proven: true,
      code: r.failureCode || 'MOCK_DECLINED',
      message: r.failureMessage || '模拟支付失败（演示用，未产生真实扣款）'
    };
  }
  if (r.status === 'pending') return { kind: 'pending', gatewayRef: r.gatewayRef };
  return { kind: 'succeeded', gatewayRef: r.gatewayRef };
};

/** 凭据不完整的统一去向：结果未知，且**不覆盖原记录、不推进任何状态** */
const payUnknown = (): ChargeResult => ({ kind: 'pending', gatewayRef: '' });

/* 一条受理记录要能当「支付结论的凭据」，必须同时满足（#40）：
 *   渠道流水号非空、受理次数是 ≥1 的整数、状态是三态之一、
 *   原尝试号 / 订单号 / 金额与本次请求逐项一致。
 * 缺一项都只能算「待核实」：查询与重放都回结果未知，
 * 不给出成功、不给出失败、不覆盖台账里那份唯一证据。
 * （实测缺陷：记录 status=unknown、无渠道流水号，查询却返回 succeeded ——
 *   旧实现只核对订单与金额，状态与流水号没有校验，未知状态落进了成功分支。） */
export type PayRecordCheck = { ok: true } | { ok: false; reason: string };

export function checkPayRecord(rec: any, intent: ChargeIntent): PayRecordCheck {
  if (!rec || typeof rec !== 'object') return { ok: false, reason: 'RECORD_MISSING' };
  if (rec.attemptToken !== intent.attemptToken) return { ok: false, reason: 'TOKEN_MISMATCH' };
  if (rec.orderNo !== intent.orderNo) return { ok: false, reason: 'ORDER_MISMATCH' };
  if (!Number.isSafeInteger(rec.amountCents) || rec.amountCents !== intent.amountCents) {
    return { ok: false, reason: 'AMOUNT_MISMATCH' };
  }
  if (!Number.isSafeInteger(rec.requests) || rec.requests < 1) {
    return { ok: false, reason: 'REQUESTS_INVALID' };
  }
  if (!['pending', 'succeeded', 'failed'].includes(rec.status)) {
    return { ok: false, reason: 'STATUS_UNKNOWN' };
  }
  if (typeof rec.gatewayRef !== 'string' || !rec.gatewayRef.trim()) {
    return { ok: false, reason: 'REF_MISSING' };
  }
  return { ok: true };
}

export const localMockGateway: PaymentGateway = {
  name: 'local-mock',

  /* 发起扣款：同一 attemptToken 只受理一次，重放回受理过的同一结论。
     先判断台账里**是否存在这个键**（hasOwnProperty，不看值的真假）：
     键存在时无论值是什么都先校验 —— 校验失败一律待核实，不新受理、
     不覆盖文件（#40 复验退回：null/false/0/空字符串原会绕过校验、
     被首次受理覆盖）。只有可信台账中确实没有这个键，才走首次受理。 */
  async charge(intent) {
    return withStoreLock(() => {
      const file = mockPayStorePath();
      const read = readLedgerAt(file);
      if (read.state === 'unreadable') return payUnknown();

      const now = new Date().toISOString();

      if (read.state === 'ok') {
        if (Object.prototype.hasOwnProperty.call(read.store.records, intent.attemptToken)) {
          const rec = read.store.records[intent.attemptToken] as MockPayRecord;
          const chk = checkPayRecord(rec, intent);
          if (!chk.ok) return payUnknown();
          rec.requests += 1;
          rec.updatedAt = now;
          saveStoreAt(file, read.store);
          return toPayResult(rec);
        }
      }

      const mode: MockOutcome = intent.simulate || 'success';
      const ref = 'mock-' + intent.attemptToken.replace(/[^a-z0-9]/gi, '').slice(0, 12);
      const record: MockPayRecord = {
        attemptToken: intent.attemptToken,
        orderNo: intent.orderNo,
        amountCents: intent.amountCents,
        status: mode === 'failure' ? 'failed' : mode === 'pending' ? 'pending' : 'succeeded',
        gatewayRef: ref,
        requests: 1,
        failureCode: mode === 'failure' ? 'MOCK_DECLINED' : null,
        failureMessage: mode === 'failure'
          ? '模拟支付失败（演示用，未产生真实扣款）' : null,
        acceptedAt: now,
        updatedAt: now
      };
      const store = read.state === 'ok' ? read.store : { records: {} as Record<string, MockPayRecord> };
      store.records[intent.attemptToken] = record;
      saveStoreAt(file, store);
      return toPayResult(record);
    });
  },

  /* 查询同一笔扣款的结论：只有渠道受理台账里**凭据完整且与请求一致**的记录
     才给明确结论（succeeded / failed，均 proven=true）。
     键不存在（扣款可能仍在途、或从未送达渠道）、键存在但凭据不完整（状态未知、
     缺流水号、受理次数不对）、对不上原尝试号/订单/金额 → 结果未知（待核实），
     绝不当失败，也不当成功，更不覆盖原记录。 */
  async query(intent) {
    return withStoreLock(() => {
      const file = mockPayStorePath();
      const read = readLedgerAt(file);
      if (read.state !== 'ok') return payUnknown();

      if (!Object.prototype.hasOwnProperty.call(read.store.records, intent.attemptToken)) {
        return payUnknown();
      }
      const rec = read.store.records[intent.attemptToken] as MockPayRecord;
      const chk = checkPayRecord(rec, intent);
      if (!chk.ok) return payUnknown();

      if (rec!.status === 'pending') {
        const mode: MockOutcome = intent.simulate || 'success';
        if (mode === 'failure') {
          rec!.status = 'failed';
          rec!.failureCode = 'MOCK_NOT_PAID';
          rec!.failureMessage = '模拟渠道确认：这笔支付没有成功（演示用）';
        } else if (mode !== 'pending') {
          rec!.status = 'succeeded';
        }
        rec!.updatedAt = new Date().toISOString();
        saveStoreAt(file, read.store);
      }
      return toPayResult(rec!);
    });
  }
};

/* ---------------- 退款通道边界 ----------------
 *
 * 与支付同一层薄边界：只负责「问渠道要一个结果」，不碰订单表、不碰流水表。
 * refund 才可能真的退钱，queryRefund 只问既有那笔的结论 ——
 * 「结果未知」的退款再被提交时只能查，不能再发起第二笔退款。
 *
 * 本地模拟渠道必须像个真渠道：**按退款号留受理记录，并且跨重启还在**。
 * 早期版本没有这层记录，查询一律返回成功 —— 于是「业务侧已提交退款请求、
 * 还没来得及调用渠道就重启」这种中断会被下一次查询判成「已退款」，
 * 而渠道其实从没收到过这笔。现在：
 *   refund      先落受理记录，再按 simulate 给结论；同一退款号只受理一次
 *   queryRefund 没有受理记录 → not_accepted（绝不当成功）
 * 受理记录落在 MOCK_REFUND_STORE 指定的 JSON 文件里，默认在数据目录下。
 */

export interface RefundIntent {
  orderNo: string;
  /** 原成功支付流水的金额：学生实际付了多少就退多少 */
  amountCents: number;
  /** 幂等键：一条退款只有一个 token，重复提交不会派生新 token */
  refundToken: string;
  /** 原成功支付流水号，方便渠道侧对账 */
  originTxnNo: string;
  /** 仅本地模拟渠道使用：让演示能稳定复现「失败」与「结果未知」 */
  simulate?: MockOutcome;
}

export type RefundResult =
  | { kind: 'succeeded'; gatewayRef: string; replayed: boolean; channelCalls?: number }
  | { kind: 'failed'; code: string; message: string; replayed: boolean; channelCalls?: number }
  | { kind: 'pending'; gatewayRef: string; replayed: boolean; channelCalls?: number }
  /* 渠道根本没有这笔退款请求。绝不能当成成功，也不能当成失败。 */
  | { kind: 'not_accepted' }
  /* 渠道证据暂时不可用（台账读不出 / 记录不完整或对不上）：
     既不能说没收到，也不能说退成功 —— 业务必须保持处理中。 */
  | { kind: 'unavailable'; reason: string };

export interface RefundGateway {
  readonly name: string;
  refund(intent: RefundIntent): Promise<RefundResult>;
  queryRefund(intent: RefundIntent): Promise<RefundResult>;
}

/* ---------------- 本地模拟渠道的受理台账（跨重启） ---------------- */

export interface MockRefundRecord {
  refundToken: string;
  orderNo: string;
  amountCents: number;
  originTxnNo: string;
  /** 渠道侧状态：受理后 pending / succeeded / failed */
  status: 'pending' | 'succeeded' | 'failed';
  gatewayRef: string;
  /** 这个退款号被「发起退款」调用的次数（渠道收到过几次请求） */
  requests: number;
  failureCode: string | null;
  failureMessage: string | null;
  acceptedAt: string;
  updatedAt: string;
}

/* 台账容器对记录形状保持宽松：退款台账放 MockRefundRecord，支付台账放
   MockPayRecord，读取与结构校验共用同一套三态语义 */
interface StoreShape { records: Record<string, any> }

/** 台账文件路径：测试与演示用 MOCK_REFUND_STORE 指到临时文件，避免跨库串号 */
export function mockRefundStorePath(): string {
  const override = (process.env.MOCK_REFUND_STORE || '').trim();
  if (override) return override;
  return path.join(DATA_DIR, 'mock-refunds.json');
}

/* 台账读取必须分三种情况，不能用「读失败就当空」糊过去：
 *   absent      文件不存在 —— 首次启动的正常状态，等于「确实一笔都没有」
 *   ok          解析成功且结构合法 —— 可信台账
 *   unreadable  文件在但读不出/解析不了 —— 证据暂时不可用，既不能说「没有」，也不能说「成功」
 * 第三种如果被当成空台账，就会把「渠道受理过但这会儿读不出来」误判成未受理，
 * 进而用原退款号补发 —— 那正是上一轮被退回的缺陷。
 */
export type LedgerRead =
  | { state: 'absent' }
  | { state: 'ok'; store: StoreShape }
  | { state: 'unreadable'; reason: string };

/** 参数化读取（退款台账与支付台账共用同一套三态语义） */
export function readLedgerAt(file: string): LedgerRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e && e.code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable', reason: 'READ_FAILED:' + ((e && e.code) || 'UNKNOWN') };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'unreadable', reason: 'PARSE_FAILED' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || !parsed.records || typeof parsed.records !== 'object' || Array.isArray(parsed.records)) {
    return { state: 'unreadable', reason: 'SHAPE_INVALID' };
  }
  return { state: 'ok', store: parsed as StoreShape };
}

export function readLedger(): LedgerRead {
  return readLedgerAt(mockRefundStorePath());
}

function saveStoreAt(file: string, store: StoreShape) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  /* 先写临时文件再改名：中途崩溃不会留下半个 JSON */
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/* 同一进程内的串行化：两个请求同时查/写台账时不会互相覆盖 */
let storeChain: Promise<unknown> = Promise.resolve();
function withStoreLock<T>(fn: () => T): Promise<T> {
  const run = storeChain.then(fn, fn);
  storeChain = run.then(() => undefined, () => undefined);
  return run as Promise<T>;
}

/** 读全部受理记录（仅演示与验收用）；台账不可读时返回空数组，同时用 mockRefundLedgerState 报状态 */
export function mockRefundRecords(): MockRefundRecord[] {
  const read = readLedger();
  if (read.state !== 'ok') return [];
  const all = read.store.records;
  return Object.keys(all).sort().map(k => all[k]);
}

export function mockRefundLedgerState(): { state: LedgerRead['state']; reason?: string } {
  const read = readLedger();
  return read.state === 'unreadable' ? { state: 'unreadable', reason: read.reason } : { state: read.state };
}

/**
 * 一条记录要能当「成功凭据」，必须同时满足：
 *   状态是明确的 succeeded、渠道流水号非空、
 *   退款号 / 订单号 / 原支付流水号 / 金额与本次请求逐项一致。
 * 少一样都只能算「证据不可用」，不能算成功。
 */
export type RecordCheck = { ok: true } | { ok: false; reason: string };

export function checkRefundRecord(rec: any, intent: RefundIntent): RecordCheck {
  if (!rec || typeof rec !== 'object') return { ok: false, reason: 'RECORD_MISSING' };
  if (rec.refundToken !== intent.refundToken) return { ok: false, reason: 'TOKEN_MISMATCH' };
  if (rec.orderNo !== intent.orderNo) return { ok: false, reason: 'ORDER_MISMATCH' };
  if (!Number.isSafeInteger(rec.amountCents) || rec.amountCents !== intent.amountCents) return { ok: false, reason: 'AMOUNT_MISMATCH' };
  if (typeof rec.originTxnNo !== 'string' || !rec.originTxnNo
      || rec.originTxnNo !== intent.originTxnNo) {
    return { ok: false, reason: 'TXN_MISMATCH' };
  }
  if (!['pending', 'succeeded', 'failed'].includes(rec.status)) {
    return { ok: false, reason: 'STATUS_UNKNOWN' };
  }
  if (!Number.isSafeInteger(rec.requests) || rec.requests < 1) {
    return { ok: false, reason: 'REQUESTS_INVALID' };
  }
  if (typeof rec.gatewayRef !== 'string' || !rec.gatewayRef.trim()) {
    return { ok: false, reason: 'REF_MISSING' };
  }
  return { ok: true };
}

const unavailable = (reason: string): RefundResult => ({ kind: 'unavailable', reason });

const toResult = (r: MockRefundRecord, replayed: boolean): RefundResult => {
  const channelCalls = r.requests;
  if (r.status === 'failed') {
    return {
      kind: 'failed', replayed, channelCalls,
      code: r.failureCode || 'MOCK_REFUND_DECLINED',
      message: r.failureMessage || '模拟退款失败（演示用，未产生真实退款）'
    };
  }
  if (r.status === 'pending') {
    return { kind: 'pending', replayed, channelCalls, gatewayRef: r.gatewayRef };
  }
  return { kind: 'succeeded', replayed, channelCalls, gatewayRef: r.gatewayRef };
};

export const localMockRefundGateway: RefundGateway = {
  name: 'local-mock',

  /* 发起退款：同一退款号只受理一次。
     台账不可读、或已有记录对不上/不完整时，一律回 unavailable 并且**不写文件** ——
     覆盖原台账就等于毁掉唯一能证明「渠道到底收没收到」的证据。 */
  async refund(intent) {
    return withStoreLock(() => {
      const read = readLedger();
      if (read.state === 'unreadable') return unavailable(read.reason);

      const now = new Date().toISOString();

      if (read.state === 'ok') {
        const existing = read.store.records[intent.refundToken];
        if (Object.prototype.hasOwnProperty.call(read.store.records, intent.refundToken)) {
          const chk = checkRefundRecord(existing, intent);
          if (!chk.ok) return unavailable(chk.reason);
          existing.requests += 1;
          existing.updatedAt = now;
          saveStoreAt(mockRefundStorePath(), read.store);
          return toResult(existing, true);
        }
      }

      const mode: MockOutcome = intent.simulate || 'success';
      const ref = 'mrefund-' + intent.refundToken.replace(/[^a-z0-9]/gi, '').slice(0, 16);
      const record: MockRefundRecord = {
        refundToken: intent.refundToken,
        orderNo: intent.orderNo,
        amountCents: intent.amountCents,
        originTxnNo: intent.originTxnNo,
        status: mode === 'failure' ? 'failed' : mode === 'pending' ? 'pending' : 'succeeded',
        gatewayRef: ref,
        requests: 1,
        failureCode: mode === 'failure' ? 'MOCK_REFUND_DECLINED' : null,
        failureMessage: mode === 'failure'
          ? '模拟退款失败（演示用，未产生真实退款）' : null,
        acceptedAt: now,
        updatedAt: now
      };
      const store = read.state === 'ok' ? read.store : { records: {} as Record<string, MockRefundRecord> };
      store.records[intent.refundToken] = record;
      saveStoreAt(mockRefundStorePath(), store);
      return toResult(record, false);
    });
  },

  /* 查询：只有「可信台账里确实没有这个号」才是 not_accepted。
     台账读不出来 → unavailable（不补发）；记录不完整/对不上 → unavailable（不报成功）。 */
  async queryRefund(intent) {
    return withStoreLock(() => {
      const read = readLedger();
      if (read.state === 'unreadable') return unavailable(read.reason);
      if (read.state === 'absent') return { kind: 'not_accepted' } as RefundResult;

      const record = read.store.records[intent.refundToken];
      if (!Object.prototype.hasOwnProperty.call(read.store.records, intent.refundToken)) return { kind: 'not_accepted' } as RefundResult;

      const chk = checkRefundRecord(record, intent);
      if (!chk.ok) return unavailable(chk.reason);

      if (record.status === 'pending') {
        const mode: MockOutcome = intent.simulate || 'success';
        if (mode === 'failure') {
          record.status = 'failed';
          record.failureCode = 'MOCK_REFUND_NOT_DONE';
          record.failureMessage = '模拟渠道确认：这笔退款没有成功（演示用）';
        } else if (mode !== 'pending') {
          record.status = 'succeeded';
        }
        record.updatedAt = new Date().toISOString();
        saveStoreAt(mockRefundStorePath(), read.store);
      }
      return toResult(record, false);
    });
  }
};
