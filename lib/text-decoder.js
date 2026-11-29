'use strict';

const { isUtf8 } = require('node:buffer');

// 子进程输出可能是 UTF-8（node/dsh），也可能是控制台代码页（Windows PowerShell 被重定向时是 GBK）。
// 先按 UTF-8 校验，不合法就切 GBK；两种都走流式解码，跨 chunk 的多字节字符不会被打断。
function utf8TailLen(buf) {
  let index = buf.length - 1;
  let continuation = 0;
  while (index >= 0 && (buf[index] & 0xc0) === 0x80 && continuation < 3) {
    index -= 1;
    continuation += 1;
  }
  if (index < 0) return continuation;
  const lead = buf[index];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return continuation + 1 < need ? continuation + 1 : 0;
}

function makeTextDecoder(onText) {
  const utf8 = new TextDecoder('utf-8');
  const gbk = new TextDecoder('gbk');
  let decoder = null;
  let pending = [];
  const push = (chunk) => {
    if (decoder) {
      const text = decoder.decode(chunk, { stream: true });
      if (text) onText(text);
      return;
    }
    pending.push(chunk);
    const buf = Buffer.concat(pending);
    const cut = buf.length - utf8TailLen(buf);
    if (cut <= 0) return;
    const ready = buf.subarray(0, cut);
    // 纯 ASCII 在两种编码下字节一致，先照常输出，遇到非 ASCII 再定编码。
    if (/^[\x00-\x7f]*$/.test(ready.toString('latin1'))) {
      onText(ready.toString('utf8'));
      pending = [buf.subarray(cut)];
      return;
    }
    decoder = isUtf8(ready) ? utf8 : gbk;
    pending = [];
    // 把尾部可能不完整的 1-3 个字节一并交给流式解码器，
    // 不能丢，否则切换编码时第一个汉字会被劈坏。
    const text = decoder.decode(buf, { stream: true });
    if (text) onText(text);
  };
  const flush = () => {
    if (decoder) {
      const text = decoder.decode();
      if (text) onText(text);
    } else if (pending.length) {
      onText(Buffer.concat(pending).toString('utf8'));
    }
    pending = [];
  };
  return { push, flush };
}

module.exports = { utf8TailLen, makeTextDecoder };
