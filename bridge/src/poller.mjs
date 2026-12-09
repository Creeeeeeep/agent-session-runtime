// Rewritten for this repository from surfcore bridge.js (v0.8.9).
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Behavior re-implemented, not a copy of upstream code.

// 消息轮询器：拉取未读 → 去重 → 交付 → 推进水位。
//
// 桥接不能依赖推送（网关经常只给「有未读」的提示），所以每 N 秒拉一次。
// 难点不在拉，而在「不重复交付」：同一批未读可能被拉到多次、发送失败后还会重放。
// 去重规则全部来自 wake-snapshot-dedupe.js（真实逻辑），这里只负责调度：
//   - 先取 undeliveredUnread()，过滤掉已交付的 seq
//   - 交付成功后 markDeliveredSeqs()，并把水位推进到最后一条
//   - 失败时退避（2s → 4s … 上限 60s），成功后立刻恢复
//
// 与原始实现的差别：原版轮询、退避、交付、埋点在一个 while 循环里；这里拆成
// 可注入的 gateway 和可单测的 tick()。

import { undeliveredUnread, markDeliveredSeqs, nextMessageSeq } from './wake-snapshot-dedupe.js';

export class MessagePoller {
  /**
   * @param {object} opts
   * @param {{ getUnread: () => Promise<Array<{seq:number, text:string}>> }} opts.gateway
   * @param {(batch: any[]) => Promise<void>|void} opts.onBatch 交付一批消息
   * @param {object} [opts.state] 持久化状态（deliveredSeqs / lastUnreadSeq），跨重启保留
   * @param {number} [opts.intervalMs=2000]
   * @param {number} [opts.maxBackoffMs=60000]
   * @param {(err: Error) => void} [opts.onError]
   */
  constructor({ gateway, onBatch, state = {}, intervalMs = 2000, maxBackoffMs = 60000, onError = () => {} }) {
    this.gateway = gateway;
    this.onBatch = onBatch;
    this.state = state;
    this.intervalMs = intervalMs;
    this.maxBackoffMs = maxBackoffMs;
    this.onError = onError;
    this.timer = null;
    this.running = false;
    this.backoff = intervalMs;
    this.ticks = 0;
    this.delivered = 0;
  }

  start() {
    if (this.running) return this;
    this.running = true;
    this.#schedule(0);
    return this;
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 单次轮询（测试直接调它，不依赖定时器）。返回本批交付条数。 */
  async tick() {
    this.ticks += 1;
    try {
      const unread = await this.gateway.getUnread();
      const batch = undeliveredUnread(this.state, unread);
      if (batch.length === 0) {
        this.backoff = this.intervalMs;
        return 0;
      }
      await this.onBatch(batch);
      // markDeliveredSeqs 返回新数组（纯函数），必须写回状态，否则下一轮会重复交付
      this.state.deliveredSeqs = markDeliveredSeqs(this.state, batch.map((m) => m.seq));
      this.state.lastUnreadSeq = nextMessageSeq({ lastUnreadSeq: this.state.lastUnreadSeq, recentMessages: batch });
      this.delivered += batch.length;
      this.backoff = this.intervalMs;
      return batch.length;
    } catch (err) {
      this.backoff = Math.min(this.maxBackoffMs, this.backoff * 2);
      try { this.onError(err); } catch { /* ignore */ }
      return 0;
    }
  }

  #schedule(delay) {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.tick();
      this.#schedule(this.backoff);
    }, delay);
    this.timer.unref?.();
  }
}
