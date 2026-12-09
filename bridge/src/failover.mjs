// Rewritten for this repository from surfcore bridge.js (v0.8.9).
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Behavior re-implemented, not a copy of upstream code.

// 失败降级：重试 + 指数退避 + 上游冷却。
//
// 桥接侧真实遇到的几类失败（按处理方式分）：
//   - 429 / 5xx / 网络断开：可重试，指数退避（1s → 2s → 4s，带抖动）
//   - 4xx（参数错、会话不存在）：不可重试，直接抛
//   - 上游连续失败：进入冷却期，期间直接快速失败，避免把队列堆死
//
// 原版把这些判断散在发送、拉取、建会话三处；这里抽成一个类，调用方只给
// 「一次尝试」和「错误是否可重试」两个信息。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Failover {
  /**
   * @param {object} opts
   * @param {number} [opts.maxAttempts=3]
   * @param {number} [opts.baseDelayMs=1000]
   * @param {number} [opts.maxDelayMs=15000]
   * @param {number} [opts.cooldownMs=60000] 连续失败后冷却多久
   * @param {(err: any) => boolean} [opts.retryable] 默认：429/5xx/网络错误可重试
   * @param {(ms: number) => Promise<void>} [opts.sleeper] 便于测试注入
   */
  constructor({ maxAttempts = 3, baseDelayMs = 1000, maxDelayMs = 15000, cooldownMs = 60000, retryable = defaultRetryable, sleeper = sleep } = {}) {
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.cooldownMs = cooldownMs;
    this.retryable = retryable;
    this.sleeper = sleeper;
    this.coolUntil = 0;
    this.failStreak = 0;
  }

  cooling(now = Date.now()) {
    return now < this.coolUntil;
  }

  /** 执行 fn，可重试错误按指数退避重试；不可重试错误立即抛。 */
  async run(fn, { onRetry = () => {} } = {}) {
    if (this.cooling()) {
      const err = new Error(`upstream cooling down (${Math.ceil((this.coolUntil - Date.now()) / 1000)}s left)`);
      err.code = 'COOLDOWN';
      throw err;
    }
    let lastErr;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const result = await fn();
        this.failStreak = 0;
        return result;
      } catch (err) {
        lastErr = err;
        if (!this.retryable(err) || attempt === this.maxAttempts) break;
        const delay = this.#delayFor(attempt);
        onRetry({ attempt, delay, error: err });
        await this.sleeper(delay);
      }
    }
    this.failStreak += 1;
    if (this.failStreak >= this.maxAttempts) this.coolUntil = Date.now() + this.cooldownMs;
    throw lastErr;
  }

  #delayFor(attempt) {
    const raw = this.baseDelayMs * 2 ** (attempt - 1);
    const jitter = Math.random() * this.baseDelayMs;
    return Math.min(this.maxDelayMs, Math.floor(raw + jitter));
  }
}

export function defaultRetryable(err) {
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (status >= 400 && status < 500) return false;
  const code = String(err?.code ?? '');
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET'].includes(code);
}
