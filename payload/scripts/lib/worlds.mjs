// 双世界 Program：真实世界 P 与可空世界 N。
// N 世界把 node_modules/@deepseek-ai/ 下 .d.ts 的属性类型改写为 `(T) | undefined | null`，
// 插件自身源码的 SourceFile 在两个世界间共享（同一节点对象），从而可以在同一节点上对比两个 checker 的结论。

import { isDeclarationFile } from './sources.mjs';
import { forEachChildNode } from './ts-compiler.mjs';

/** @typedef {import('./ts-compiler.mjs').CompilerSession} CompilerSession */

/** @param {string} fileName */
export function isUpstreamDeclaration(fileName) {
  return fileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/') && isDeclarationFile(fileName);
}

/**
 * 把属性签名、属性声明与 getter 的类型套上 `(T) | undefined | null`。
 * @param {CompilerSession} compiler
 * @param {string} fileName
 * @param {string} text
 */
export function rewriteNullable(compiler, fileName, text) {
  const { ts } = compiler;
  const sf = compiler.createSourceFile(fileName, text);
  /** @type {{ pos: number, text: string, order: number }[]} */
  const edits = [];
  let order = 0;
  /** @param {import('typescript').TypeNode} t */
  const wrap = (t) => {
    if (ts.isTypeOperatorNode(t) && t.operator === ts.SyntaxKind.UniqueKeyword) return;
    edits.push({ pos: t.getStart(sf), text: '(', order: order++ });
    edits.push({ pos: t.end, text: ') | undefined | null', order: order++ });
  };
  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    if ((ts.isPropertySignature(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessorDeclaration(node)) && node.type) {
      wrap(node.type);
    }
    forEachChildNode(ts, node, visit);
  };
  visit(sf);
  edits.sort((a, b) => b.pos - a.pos || b.order - a.order);
  let out = text;
  for (const e of edits) out = out.slice(0, e.pos) + e.text + out.slice(e.pos);
  return out;
}

/**
 * @param {CompilerSession} compiler
 * @param {string[]} rootNames
 * @param {import('typescript').CompilerOptions} options
 * @param {string} [configDir]
 * @returns {{ real: import('./ts-compiler.mjs').CompiledProgram, nullable: import('./ts-compiler.mjs').CompiledProgram, dispose: () => void }}
 */
export function createWorldPrograms(compiler, rootNames, options, configDir) {
  return compiler.createWorldPrograms({
    rootNames,
    options,
    configDir,
    shouldRewrite: isUpstreamDeclaration,
    rewriteText: (fileName, text) => rewriteNullable(compiler, fileName, text),
  });
}
