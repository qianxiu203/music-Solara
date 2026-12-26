/**
 * 第三方 jpeg-decoder 的最小类型声明（原始文件无 .d.ts）
 */
declare function decode(data: Uint8Array, options?: Record<string, unknown>): {
  width: number;
  height: number;
  data: Uint8Array;
};
export default decode;
export { decode };
