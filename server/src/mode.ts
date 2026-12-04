/* 运行模式的唯一判定处。
 *
 * 规则只有一条，但必须只有一个地方实现 —— 环境变量散落在各处判断，
 * 迟早出现「接口关了、控制台还开着」这种半开状态。
 *
 *   默认（没有任何环境变量）           → 演示能力关闭
 *   DEMO_OPS=1                         → 演示能力开启
 *   NODE_ENV=production 且 DEMO_OPS=1  → 仍然关闭（生产优先）
 */

export type DemoReason =
  /** 没有显式要求，默认关闭 */
  | 'not-requested'
  /** 显式开启 */
  | 'explicit'
  /** 生产模式，忽略演示开关 */
  | 'production';

export interface Mode {
  nodeEnv: string;
  isProd: boolean;
  demoEnabled: boolean;
  reason: DemoReason;
  /** 给启动日志用的一句话，说明为什么是这个状态 */
  note: string;
}

export interface ModeInput {
  nodeEnv?: string;
  demoOps?: string;
}

export function resolveMode(input: ModeInput = {}): Mode {
  const nodeEnv = (input.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim();
  const demoOps = (input.demoOps ?? process.env.DEMO_OPS ?? '').trim();

  const isProd = nodeEnv === 'production';
  const requested = demoOps === '1';

  if (!requested) {
    return {
      nodeEnv, isProd, demoEnabled: false, reason: 'not-requested',
      note: '默认模式：只开放公开查询，演示接口与演示控制台关闭'
    };
  }
  if (isProd) {
    return {
      nodeEnv, isProd, demoEnabled: false, reason: 'production',
      note: '生产模式：已忽略 DEMO_OPS，演示接口与演示控制台强制关闭'
    };
  }
  return {
    nodeEnv, isProd, demoEnabled: true, reason: 'explicit',
    note: '本机演示模式：演示接口与演示控制台已开启（仅限本机）'
  };
}

/** 回环来源判定：用于「允许本机任意端口」这条跨域规则 */
export function isLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try { url = new URL(origin); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
}
