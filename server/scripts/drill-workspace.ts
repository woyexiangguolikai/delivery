/* 演练工作区的生命周期：建在系统临时目录下，跑完必须删掉。
 *
 * 单独抽出来的原因：这段逻辑以前散在 stage-drill.ts 里，而且**只建不删**，
 * 于是 runbook 说「临时目录跑完删除」、实际每跑一次就多留一个目录 —— 说明与行为分叉。
 * 现在只有一处实现，并且「删失败」是一个可返回、可断言的结果，不是一个被吞掉的异常。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export interface DisposeOptions {
  /** 注入用：默认 fs.rmSync。测试用它模拟「删不掉」。 */
  rm?: (dir: string) => void;
  /** 重试次数（Windows 上子进程句柄释放有延迟）。 */
  retries?: number;
  /** 每次重试之间的等待毫秒数。 */
  delayMs?: number;
}

export interface DisposeResult {
  ok: boolean;
  error?: string;
}

/** 在系统临时目录下建一个 0700 的工作区，返回绝对路径。 */
export function createWorkspace(prefix = 'dsh-stage-drill-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* Windows 上 chmod 是空操作，忽略 */
  }
  return dir;
}

/**
 * 删除工作区，并**确认它真的没了**。
 * 返回 ok=false 时调用方必须把这件事报出来（打印路径 + 非零退出码），
 * 不能静默忽略 —— 否则又回到「说删了其实没删」。
 */
export async function disposeWorkspace(dir: string, opts: DisposeOptions = {}): Promise<DisposeResult> {
  const rm = opts.rm ?? ((d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const retries = Math.max(1, opts.retries ?? 3);
  const delayMs = opts.delayMs ?? 200;

  let lastError = '目录仍然存在（删除未生效）';
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      rm(dir);
      if (!fs.existsSync(dir)) return { ok: true };
      lastError = '目录仍然存在（删除未生效）';
    } catch (e) {
      lastError = (e as Error)?.message || String(e);
    }
    if (attempt < retries) await sleep(delayMs);
  }
  return { ok: false, error: lastError };
}
