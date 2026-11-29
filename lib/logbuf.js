'use strict';

const { maskToken, extractTokenUrl } = require('./util');

const RING_MAX = 4000;
const FLUSH_INTERVAL_MS = 80;
const FLUSH_BATCH_MAX = 400;
const FLUSH_HARD_MAX = 4000;

// 日志环形缓冲 + 批量推送。进入缓冲和界面的文本先打码，token 只交给主进程自己保存。
class LogBuffer {
  constructor(options) {
    const opts = options || {};
    this.ringMax = opts.ringMax || RING_MAX;
    this.flushIntervalMs = opts.flushIntervalMs || FLUSH_INTERVAL_MS;
    this.batchMax = opts.batchMax || FLUSH_BATCH_MAX;
    this.hardMax = opts.hardMax || FLUSH_HARD_MAX;
    this.onBatch = opts.onBatch || null;
    this.onTokenUrl = opts.onTokenUrl || null;
    this.ring = [];
    this.pending = [];
    this.seq = 0;
    this.timer = null;
  }

  push(stream, text) {
    const clean = String(text).replace(/^\uFEFF/, '');
    if (clean.includes('token=')) {
      const token = extractTokenUrl(clean);
      if (token && this.onTokenUrl) this.onTokenUrl(token);
    }
    const display = maskToken(clean);
    const entry = { seq: ++this.seq, t: Date.now(), stream, text: display };
    this.pending.push(entry);
    this.ring.push(entry);
    if (this.ring.length > this.ringMax) this.ring.splice(0, this.ring.length - this.ringMax);
    if (!this.timer) this.timer = setTimeout(this.flush, this.flushIntervalMs);
    return entry;
  }

  flush = () => {
    // 手动 flush 时也要把待触发的定时器摘掉，否则句柄丢失后无法清理，
    // 会白挂一个定时器（测试里表现为进程迟迟不退出）。
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending.length) return;
    let batch = this.pending.splice(0, this.pending.length);
    // 首次打开时 tail 会一次性回填历史日志，几百行是正常量：分块发完，不丢。
    // 只有单轮超过硬上限（真正的输出洪水）才丢最早的并留下提示。
    if (batch.length > this.hardMax) {
      const dropped = batch.length - this.hardMax;
      batch = batch.slice(dropped);
      // 提示占用“最后一条被丢弃日志”的序号，保证批次内序号仍单调递增，
      // 渲染层按 seq 去重时才不会把保留的 4000 行一起丢掉。
      batch.unshift({
        seq: batch[0].seq - 1,
        t: Date.now(),
        stream: 'system',
        text: '[控制台] 输出过快，已丢弃较早的 ' + dropped + ' 行。'
      });
    }
    if (!this.onBatch) return;
    for (let start = 0; start < batch.length; start += this.batchMax) {
      this.onBatch(batch.slice(start, start + this.batchMax));
    }
  };

  all() {
    return this.ring.slice();
  }

  clear() {
    this.ring.length = 0;
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { LogBuffer, RING_MAX, FLUSH_INTERVAL_MS, FLUSH_BATCH_MAX, FLUSH_HARD_MAX };
