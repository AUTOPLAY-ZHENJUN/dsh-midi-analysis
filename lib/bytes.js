/**
 * 与运行环境无关的字节工具：同一套分析引擎既跑在 Node（Host 工具），
 * 也跑在浏览器（侧栏分析台），所以这里不依赖 Node 的 Buffer 全局。
 */

/**
 * 把 ArrayBuffer / 任意 TypedArray / 数字数组归一成 Uint8Array 视图（零拷贝优先）。
 * @param {ArrayBuffer|ArrayBufferView|ArrayLike<number>} input
 * @returns {Uint8Array}
 */
export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return Uint8Array.from(input);
}

/**
 * 取 [start, end) 区间的 Latin-1 字符串（等价于 Buffer#toString('latin1', start, end)）。
 * @param {Uint8Array} bytes
 * @param {number} [start=0]
 * @param {number} [end=bytes.length]
 * @returns {string}
 */
export function latin1(bytes, start = 0, end = bytes.length) {
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}
