/* 统一的错误形状：{ error: { code, message, details } }
 *
 * code 是给前端分支用的机器可读值（例如 SHOP_SITE_MISMATCH），
 * message 是给人看的中文说明。前端只对 code 做判断，不改 message 做匹配。
 */

export type ErrorCode =
  | 'MISSING_PARAM'
  | 'BAD_PARAM'
  | 'BAD_JSON'
  | 'BAD_QTY'
  | 'EMPTY_CART'
  | 'SITE_NOT_FOUND'
  | 'BUILDING_NOT_FOUND'
  | 'SHOP_NOT_FOUND'
  | 'DISH_NOT_FOUND'
  | 'BUILDING_SITE_MISMATCH'
  | 'SHOP_SITE_MISMATCH'
  | 'DISH_NOT_IN_SHOP'
  | 'NOT_DELIVERABLE'
  | 'SHOP_PAUSED'
  | 'SHOP_CLOSED'
  | 'DISH_SOLD_OUT'
  | 'DISH_STOCK_SHORT'
  | 'BELOW_MIN_ORDER'
  | 'QUOTE_CHANGED'
  | 'STUDENT_REQUIRED'
  | 'STUDENT_UNKNOWN'
  | 'SESSION_REQUIRED'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_PAYABLE'
  | 'ORDER_NOT_PAID'
  | 'ORDER_NOT_ACCEPTED'
  | 'ORDER_STATE_CONFLICT'
  | 'ORDER_NOT_REJECTABLE'
  | 'ORDER_NOT_CANCELLABLE'
  | 'PAYMENT_RESULT_UNKNOWN'
  | 'REFUND_NOT_FOUND'
  | 'AFTER_SALES_REASON_REQUIRED'
  | 'AFTER_SALES_EMPTY'
  | 'AFTER_SALES_NOT_DELIVERED'
  | 'AFTER_SALES_LINE_NOT_FOUND'
  | 'AFTER_SALES_QTY_TAKEN'
  | 'AFTER_SALES_ZERO_AMOUNT'
  | 'AFTER_SALES_NOT_FOUND'
  | 'AFTER_SALES_NOT_PENDING'
  | 'REJECT_REASON_REQUIRED'
  | 'BAD_REASON'
  | 'RIDER_SESSION_REQUIRED'
  | 'RIDER_NOT_FOUND'
  | 'MANAGER_SESSION_REQUIRED'
  | 'MANAGER_UNKNOWN'
  | 'BAD_PERIOD'
  | 'BAD_DATE'
  | 'ORDER_NOT_IN_STATION'
  | 'BAD_AMOUNT'
  | 'BAD_VOUCHER'
  | 'VOUCHER_USED'
  | 'VOUCHER_CONFLICT'
  | 'PAYOUT_OVER_BALANCE'
  | 'EXPORT_STALE'
  | 'RATE_MISSING'
  | 'TASK_NOT_COMPLETED'
  | 'RIDER_UNKNOWN'
  | 'STATION_NOT_FOUND'
  | 'STATION_NOT_IN_SITE'
  | 'TASK_NOT_FOUND'
  | 'TASK_TAKEN'
  | 'TASK_NOT_CLAIMABLE'
  | 'TASK_NOT_PICKABLE'
  | 'TASK_NOT_ARRIVABLE'
  | 'TASK_NOT_DELIVERABLE'
  | 'NOT_YOUR_TASK'
  | 'NOT_YOUR_STATION'
  | 'NOT_YOUR_SITE'
  | 'SAME_RIDER_RELAY'
  | 'MERCHANT_SESSION_REQUIRED'
  | 'MERCHANT_UNKNOWN'
  | 'BAD_STATUS'
  | 'DEMO_DISABLED'
  | 'ORIGIN_NOT_ALLOWED'
  | 'NOT_FOUND'
  | 'INTERNAL';

export class ApiError extends Error {
  status: number;
  code: ErrorCode;
  details?: unknown;

  constructor(status: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const bad = (code: ErrorCode, message: string, details?: unknown) =>
  new ApiError(400, code, message, details);

export const notFound = (code: ErrorCode, message: string, details?: unknown) =>
  new ApiError(404, code, message, details);

/** 409：参数各自合法，但组合起来不成立（跨校串号、不配送都属于这一类） */
export const conflict = (code: ErrorCode, message: string, details?: unknown) =>
  new ApiError(409, code, message, details);

/** 403：服务端判断「这个入口现在不该对外」，不是参数问题 */
export const forbidden = (code: ErrorCode, message: string, details?: unknown) =>
  new ApiError(403, code, message, details);
