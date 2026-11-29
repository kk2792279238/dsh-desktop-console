'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { LogBuffer } = require('../lib/logbuf');
const { makeTextDecoder } = require('../lib/text-decoder');

function makeBuffer(options) {
  const batches = [];
  const tokens = [];
  const buffer = new LogBuffer({
    ...(options || {}),
    onBatch: (batch) => batches.push(...batch),
    onTokenUrl: (url) => tokens.push(url)
  });
  return { buffer, batches, tokens };
}

test('push 会把 token 打码后入库，并单独上报真实地址', () => {
  const { buffer, tokens } = makeBuffer();
  buffer.push('stdout', 'listen http://127.0.0.1:3080/?token=s3cr3t now');
  assert.equal(tokens.length, 1);
  assert.match(tokens[0], /token=s3cr3t/);
  assert.match(buffer.all()[0].text, /token=\*\*\*/);
  assert.equal(buffer.all()[0].text.includes('s3cr3t'), false);
});

test('ring 超过上限时丢弃最早的日志', () => {
  const { buffer } = makeBuffer({ ringMax: 3, flushIntervalMs: 100000 });
  for (let i = 1; i <= 5; i += 1) buffer.push('stdout', 'line ' + i);
  const ring = buffer.all();
  assert.equal(ring.length, 3);
  assert.deepEqual(ring.map((e) => e.text), ['line 3', 'line 4', 'line 5']);
  buffer.dispose();
});

test('flush 按批推送到界面，序号单调递增', () => {
  const { buffer, batches } = makeBuffer({ batchMax: 2, flushIntervalMs: 100000 });
  for (let i = 1; i <= 5; i += 1) buffer.push('stdout', 'line ' + i);
  buffer.flush();
  assert.deepEqual(batches.map((e) => e.text), ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
  const seqs = batches.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  buffer.dispose();
});

test('输出洪水超过硬上限时保留尾部并留下提示', () => {
  const { buffer, batches } = makeBuffer({ hardMax: 3, batchMax: 100, flushIntervalMs: 100000 });
  for (let i = 1; i <= 6; i += 1) buffer.push('stdout', 'line ' + i);
  buffer.flush();
  const texts = batches.map((e) => e.text);
  assert.equal(texts.length, 4);
  assert.match(texts[0], /已丢弃较早的 3 行/);
  assert.deepEqual(texts.slice(1), ['line 4', 'line 5', 'line 6']);
  const seqs = batches.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  buffer.dispose();
});

test('clear 清空历史但不清空序号', () => {
  const { buffer } = makeBuffer({ flushIntervalMs: 100000 });
  buffer.push('stdout', 'a');
  const seqBefore = buffer.seq;
  buffer.clear();
  assert.equal(buffer.all().length, 0);
  buffer.push('stdout', 'b');
  assert.equal(buffer.seq, seqBefore + 1);
  buffer.dispose();
});

test('text decoder 在 GBK 输出下不产生乱码', () => {
  const chunks = [];
  const decoder = makeTextDecoder((text) => chunks.push(text));
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // “中文”的 GBK 编码
  decoder.push(gbk);
  decoder.flush();
  assert.equal(chunks.join(''), '中文');
});

test('text decoder 处理跨块被劈开的汉字', () => {
  const chunks = [];
  const decoder = makeTextDecoder((text) => chunks.push(text));
  const utf8 = Buffer.from('中文测试', 'utf8');
  decoder.push(utf8.subarray(0, 4));
  decoder.push(utf8.subarray(4));
  decoder.flush();
  assert.equal(chunks.join(''), '中文测试');
});

test('text decoder 原样透传 ASCII', () => {
  const chunks = [];
  const decoder = makeTextDecoder((text) => chunks.push(text));
  decoder.push(Buffer.from('hello '));
  decoder.push(Buffer.from('world\n'));
  decoder.flush();
  assert.equal(chunks.join(''), 'hello world\n');
});
