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

export interface RefundGateway {
  readonly name: string;
  refund(intent: RefundIntent): Promise<ChargeResult>;
  queryRefund(intent: RefundIntent): Promise<ChargeResult>;
}

export const localMockRefundGateway: RefundGateway = {
  name: 'local-mock',
  async refund(intent) {
    const mode: MockOutcome = intent.simulate || 'success';
    const ref = 'mrefund-' + intent.refundToken.replace(/[^a-z0-9]/gi, '').slice(0, 12);

    if (mode === 'failure') {
      return {
        kind: 'failed',
        code: 'MOCK_REFUND_DECLINED',
        message: '模拟退款失败（演示用，未产生真实退款）'
      };
    }
    if (mode === 'pending') {
      return { kind: 'pending', gatewayRef: ref };
    }
    return { kind: 'succeeded', gatewayRef: ref };
  },

  async queryRefund(intent) {
    const mode: MockOutcome = intent.simulate || 'success';
    const ref = 'mrefund-' + intent.refundToken.replace(/[^a-z0-9]/gi, '').slice(0, 12);

    if (mode === 'failure') {
      return {
        kind: 'failed',
        code: 'MOCK_REFUND_NOT_DONE',
        message: '模拟渠道确认：这笔退款没有成功（演示用）'
      };
    }
    if (mode === 'pending') {
      return { kind: 'pending', gatewayRef: ref };
    }
    return { kind: 'succeeded', gatewayRef: ref };
  }
};
