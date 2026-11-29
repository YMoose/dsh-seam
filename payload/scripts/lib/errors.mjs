// 退出码边界与错误类型：
//   0 —— 已执行检查全部通过且具备非空正向证据（兼容）
//   1 —— 问题空间内检出违约（不兼容 / 契约违约）
//   2 —— 未能完成验证（参数、输入、环境、工具内部异常等）

export const EXIT_OK = 0;
export const EXIT_VIOLATION = 1;
export const EXIT_UNVERIFIED = 2;

/** 未能完成验证（exit 2）。`hint` 为面向用户的可操作指引，只指向工具自身命令或契约修复。 */
export class UnverifiedError extends Error {
  /**
   * @param {string} message
   * @param {{ hint?: string, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'UnverifiedError';
    /** @type {string | undefined} */
    this.hint = options.hint;
    this.exitCode = EXIT_UNVERIFIED;
  }
}

/** 命令行用法错误（未知命令/选项、互斥组合、缺值），同属 exit 2。 */
export class UsageError extends UnverifiedError {
  /**
   * @param {string} message
   * @param {{ hint?: string }} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'UsageError';
  }
}

/**
 * 多个退出码按 2 > 1 > 0 取最严重的一项。
 * @param {number[]} codes
 * @returns {number}
 */
export function worstExitCode(codes) {
  if (codes.includes(EXIT_UNVERIFIED)) return EXIT_UNVERIFIED;
  if (codes.includes(EXIT_VIOLATION)) return EXIT_VIOLATION;
  return EXIT_OK;
}
