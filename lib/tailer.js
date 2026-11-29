'use strict';

const fs = require('node:fs');
const fsp = fs.promises;

const TAIL_POLL_MS = 500;
const TAIL_READ_MAX = 512 * 1024;
const TAIL_BACKLOG_MAX = 64 * 1024;
const TAIL_CARRY_MAX = 64 * 1024;

function initialTailOffset(abs) {
  try {
    const stat = fs.statSync(abs);
    if (stat.size <= TAIL_BACKLOG_MAX) return 0;
    let start = stat.size - TAIL_BACKLOG_MAX;
    const fd = fs.openSync(abs, 'r');
    try {
      const buffer = Buffer.alloc(stat.size - start);
      const read = fs.readSync(fd, buffer, 0, buffer.length, start);
      const newline = buffer.subarray(0, read).indexOf(0x0a);
      if (newline >= 0) start += newline + 1;
    } finally {
      fs.closeSync(fd);
    }
    return start;
  } catch (err) {
    return 0;
  }
}

// 文件日志跟随：按行推到日志缓冲。只在文件集合变化时重建，保留 offset，
// 避免保存配置时把最近 64KB 再刷一遍。
class Tailer {
  constructor(options) {
    const opts = options || {};
    this.onLine = opts.onLine;
    this.pollMs = opts.pollMs || TAIL_POLL_MS;
    this.readMax = opts.readMax || TAIL_READ_MAX;
    this.carryMax = opts.carryMax || TAIL_CARRY_MAX;
    this.tails = new Map();
    this.busy = false;
    this.timer = null;
  }

  sync(files) {
    const wanted = new Map();
    for (const abs of files || []) {
      if (wanted.has(abs)) continue;
      wanted.set(abs, this.tails.get(abs) || { offset: initialTailOffset(abs), carry: '' });
    }

    let same = wanted.size === this.tails.size;
    if (same) {
      for (const key of wanted.keys()) {
        if (!this.tails.has(key)) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;

    this.tails.clear();
    for (const [abs, tail] of wanted) this.tails.set(abs, tail);

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tails.size) this.timer = setInterval(() => this.poll(), this.pollMs);
    return true;
  }

  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const [abs, tail] of Array.from(this.tails.entries())) {
        let stat;
        try {
          stat = await fsp.stat(abs);
        } catch (err) {
          continue;
        }
        if (stat.size < tail.offset) {
          tail.offset = 0;
          tail.carry = '';
        }
        if (stat.size === tail.offset) continue;

        const length = Math.min(stat.size - tail.offset, this.readMax);
        let chunk = '';
        let handle = null;
        try {
          handle = await fsp.open(abs, 'r');
          const buffer = Buffer.alloc(length);
          const read = await handle.read(buffer, 0, length, tail.offset);
          if (!read.bytesRead) continue;
          chunk = buffer.subarray(0, read.bytesRead).toString('utf8');
          tail.offset += read.bytesRead;
        } catch (err) {
          continue;
        } finally {
          if (handle) {
            try {
              await handle.close();
            } catch (err) {
              /* 忽略关闭失败 */
            }
          }
        }

        const stream = /\.err\.log$|stderr/i.test(abs) ? 'stderr' : 'stdout';
        const parts = (tail.carry + chunk).split(/\r\n|\n|\r/);
        let carry = parts.pop();
        if (carry.length > this.carryMax) {
          parts.push(carry.slice(0, this.carryMax) + ' …[单行过长，已截断]');
          carry = '';
        }
        tail.carry = carry;
        for (const line of parts) this.onLine(stream, line);
      }
    } finally {
      this.busy = false;
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { Tailer, initialTailOffset, TAIL_POLL_MS, TAIL_READ_MAX, TAIL_BACKLOG_MAX, TAIL_CARRY_MAX };
