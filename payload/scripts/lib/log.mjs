// 分级终端输出：✗ 违约 / ! 提示 / ✓ 通过 / i 信息。
// 违约与未能完成验证写 stderr，其余写 stdout。

/** @param {string} text @param {number} depth */
function indent(text, depth) {
  const pad = '  '.repeat(depth);
  return text
    .split('\n')
    .map((line) => pad + line)
    .join('\n');
}

export const log = {
  /** 问题空间内检出的违约。 @param {string} msg @param {number} [depth] */
  violation(msg, depth = 0) {
    process.stderr.write(indent(`✗ ${msg}`, depth) + '\n');
  },
  /** 违约明细行（与 violation 同写 stderr）。 @param {string} msg @param {number} [depth] */
  violationDetail(msg, depth = 1) {
    process.stderr.write(indent(msg, depth) + '\n');
  },
  /** 未能完成验证的原因。 @param {string} msg @param {string} [hint] */
  unverified(msg, hint) {
    process.stderr.write(`✗ 未能完成验证：${msg}\n`);
    if (hint) process.stderr.write(`  → ${hint}\n`);
  },
  /** 不阻断、但需要用户知晓的提示。 @param {string} msg @param {number} [depth] */
  notice(msg, depth = 0) {
    process.stdout.write(indent(`! ${msg}`, depth) + '\n');
  },
  /** 通过的检查。 @param {string} msg @param {number} [depth] */
  ok(msg, depth = 0) {
    process.stdout.write(indent(`✓ ${msg}`, depth) + '\n');
  },
  /** 一般信息。 @param {string} msg @param {number} [depth] */
  info(msg, depth = 0) {
    process.stdout.write(indent(`i ${msg}`, depth) + '\n');
  },
  /** 无前缀明细行。 @param {string} msg @param {number} [depth] */
  detail(msg, depth = 1) {
    process.stdout.write(indent(msg, depth) + '\n');
  },
};
