// Rewritten for this repository from surfcore bridge.js (v0.8.9).
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Behavior re-implemented, not a copy of upstream code.

// 会话串行队列（从桥接主循环里抽出的最小实现）。
//
// 为什么需要：同一个会话同一时刻只能有一个回合在跑。两条消息并发进来时，
// 后一条如果直接改 session（或直接调 prompt），会和前一条抢同一份会话状态，
// 表现为「回答串台」「两个回合互相覆盖」。所以按会话 key 串行，不同会话并行。
//
// 与原始实现的差别：原版把队列、重试、超时、埋点揉在 bridge.js 的一个大函数里；
// 这里拆成独立类，只保留「按 key 串行 + 超时 + 错误回调」三件事，便于单测。

export class KeyedQueue {
  /**
   * @param {object} opts
   * @param {number} [opts.timeoutMs=120000] 单个任务超时；超时不会取消已发出的 fetch，只让调用方先失败
   * @param {(err: Error, key: string) => void} [opts.onError] 任务抛错时的回调（不影响后续任务）
   */
  constructor({ timeoutMs = 120000, onError = () => {} } = {}) {
    this.timeoutMs = timeoutMs;
    this.onError = onError;
    /** @type {Map<string, Promise<void>>} 每个 key 的「队尾」 */
    this.tails = new Map();
    this.depth = new Map();
    this.total = 0;
    this.failed = 0;
  }

  /**
   * 把一个任务排到 key 的队尾。返回任务自身的结果（不是队列的）。
   * 同一 key 的任务按调用顺序执行；不同 key 并发。
   */
  run(key, fn) {
    const prev = this.tails.get(key) ?? Promise.resolve();
    this.depth.set(key, (this.depth.get(key) ?? 0) + 1);
    this.total += 1;

    const task = prev
      .catch(() => {}) // 前一个任务失败不阻塞后一个
      .then(() => this.#withTimeout(fn))
      .catch((err) => {
        this.failed += 1;
        try { this.onError(err, key); } catch { /* 回调自身失败不影响队列 */ }
        throw err;
      })
      .finally(() => {
        const left = (this.depth.get(key) ?? 1) - 1;
        if (left <= 0) this.depth.delete(key);
        else this.depth.set(key, left);
      });

    // 队尾用「已结算」的 promise，避免未捕获拒绝
    this.tails.set(key, task.then(() => {}, () => {}));
    return task;
  }

  #withTimeout(fn) {
    if (!this.timeoutMs || this.timeoutMs <= 0) return Promise.resolve().then(fn);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`queue timeout after ${this.timeoutMs}ms`)), this.timeoutMs);
      timer.unref?.();
    });
    return Promise.race([Promise.resolve().then(fn), timeout]).finally(() => clearTimeout(timer));
  }

  stats() {
    return { keys: this.depth.size, pending: [...this.depth.values()].reduce((a, b) => a + b, 0), total: this.total, failed: this.failed };
  }
}
