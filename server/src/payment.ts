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
  | { kind: 'failed'; code: string; message: string }
  | { kind: 'pending'; gatewayRef: string };

/** 查询既有支付的结果：不产生新扣款，只问渠道「那一笔到底成没成」 */
export interface PaymentGateway {
  readonly name: string;
  charge(intent: ChargeIntent): Promise<ChargeResult>;
  query(intent: ChargeIntent): Promise<ChargeResult>;
}

export const localMockGateway: PaymentGateway = {
  name: 'local-mock',
  async charge(intent) {
    const mode: MockOutcome = intent.simulate || 'success';
    const ref = 'mock-' + intent.attemptToken.replace(/[^a-z0-9]/gi, '').slice(0, 12);

    if (mode === 'failure') {
      return {
        kind: 'failed',
        code: 'MOCK_DECLINED',
        message: '模拟支付失败（演示用，未产生真实扣款）'
      };
    }
    if (mode === 'pending') {
      /* 渠道没给结果：尝试留在「确认中」，等学生查询或重试时再定 */
      return { kind: 'pending', gatewayRef: ref };
    }
    return { kind: 'succeeded', gatewayRef: ref };
  },

  /* 查询同一个尝试：上面「结果未知」的那笔，再问一次就会有结论 */
  async query(intent) {
    const mode: MockOutcome = intent.simulate || 'success';
    const ref = 'mock-' + intent.attemptToken.replace(/[^a-z0-9]/gi, '').slice(0, 12);

    if (mode === 'failure') {
      return {
        kind: 'failed',
        code: 'MOCK_NOT_PAID',
        message: '模拟渠道确认：这笔支付没有成功（演示用）'
      };
    }
    if (mode === 'pending') {
      return { kind: 'pending', gatewayRef: ref };
    }
    return { kind: 'succeeded', gatewayRef: ref };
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
  | { kind: 'not_accepted' };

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

interface StoreShape { records: Record<string, MockRefundRecord> }

/** 台账文件路径：测试与演示用 MOCK_REFUND_STORE 指到临时文件，避免跨库串号 */
export function mockRefundStorePath(): string {
  const override = (process.env.MOCK_REFUND_STORE || '').trim();
  if (override) return override;
  return path.join(DATA_DIR, 'mock-refunds.json');
}

function loadStore(): StoreShape {
  try {
    const raw = fs.readFileSync(mockRefundStorePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.records) return parsed as StoreShape;
  } catch { /* 文件不存在或损坏：当成空台账 */ }
  return { records: {} };
}

function saveStore(store: StoreShape) {
  const file = mockRefundStorePath();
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

/** 读全部受理记录（仅演示与验收用） */
export function mockRefundRecords(): MockRefundRecord[] {
  const all = loadStore().records;
  return Object.keys(all).sort().map(k => all[k]);
}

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

  /* 发起退款：同一退款号只受理一次。重复发起不会产生第二笔，
     只把「收到过几次请求」记下来，并把既有结论原样回给对方（replayed=true）。 */
  async refund(intent) {
    return withStoreLock(() => {
      const store = loadStore();
      const token = intent.refundToken;
      const now = new Date().toISOString();
      const existing = store.records[token];

      if (existing) {
        existing.requests += 1;
        existing.updatedAt = now;
        saveStore(store);
        return toResult(existing, true);
      }

      const mode: MockOutcome = intent.simulate || 'success';
      const ref = 'mrefund-' + token.replace(/[^a-z0-9]/gi, '').slice(0, 16);
      const record: MockRefundRecord = {
        refundToken: token,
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
      store.records[token] = record;
      saveStore(store);
      return toResult(record, false);
    });
  },

  /* 查询：没有受理记录就是 not_accepted —— 这是本轮修复的核心，
     不能因为「演示默认成功」就把从没收到过的退款判成已退。
     有受理记录时，pending 表示渠道这次给了结论（按 simulate 收敛）。 */
  async queryRefund(intent) {
    return withStoreLock(() => {
      const store = loadStore();
      const token = intent.refundToken;
      const record = store.records[token];
      if (!record) return { kind: 'not_accepted' } as RefundResult;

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
        saveStore(store);
      }
      return toResult(record, false);
    });
  }
};
