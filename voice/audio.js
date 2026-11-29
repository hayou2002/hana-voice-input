/**
 * 语音输入用到的字节工具。
 *
 * 识别适配器只需要 base64 互转；这里保持和 voice-reader 里同名函数一致，
 * 迁移过来的 adapters.js 不用改 import 路径就能跑。
 */

export function base64ToBytes(value) {
  return new Uint8Array(Buffer.from(String(value || ""), "base64"));
}

export function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}
