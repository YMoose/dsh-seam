// 双世界 Program：真实世界 P 与可空世界 N。
// N 世界把 node_modules/@deepseek-ai/ 下 .d.ts 的属性类型改写为 `(T) | undefined | null`，
// 插件自身源码的 SourceFile 在两个世界间共享（同一节点对象），从而可以在同一节点上对比两个 checker 的结论。

import { isDeclarationFile } from './sources.mjs';

/** @typedef {typeof import('typescript')} TS */

/** @param {string} fileName */
export function isUpstreamDeclaration(fileName) {
  return fileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/') && isDeclarationFile(fileName);
}

/**
 * 把属性签名、属性声明与 getter 的类型套上 `(T) | undefined | null`。
 * @param {TS} ts
 * @param {string} fileName
 * @param {string} text
 */
export function rewriteNullable(ts, fileName, text) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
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
    ts.forEachChild(node, visit);
  };
  visit(sf);
  edits.sort((a, b) => b.pos - a.pos || b.order - a.order);
  let out = text;
  for (const e of edits) out = out.slice(0, e.pos) + e.text + out.slice(e.pos);
  return out;
}

/**
 * @param {TS} ts
 * @param {string[]} rootNames
 * @param {import('typescript').CompilerOptions} options
 * @param {string} [configDir]
 * @returns {{ real: import('typescript').Program, nullable: import('typescript').Program, host: import('typescript').CompilerHost }}
 */
export function createWorldPrograms(ts, rootNames, options, configDir) {
  const baseHost = ts.createCompilerHost(options, true);
  const host = configDir ? Object.assign(Object.create(baseHost), { getCurrentDirectory: () => configDir }) : baseHost;
  const baseGet = host.getSourceFile.bind(host);
  /** @type {Map<string, import('typescript').SourceFile | undefined>} */
  const shared = new Map();
  /** @type {import('typescript').CompilerHost['getSourceFile']} */
  const getShared = (fileName, langOrOptions, onError, shouldCreate) => {
    const fmt = typeof langOrOptions === 'object' ? String(langOrOptions.impliedNodeFormat) : '';
    const key = `${fileName}\0${fmt}`;
    if (shared.has(key)) return shared.get(key);
    const sf = baseGet(fileName, langOrOptions, onError, shouldCreate);
    shared.set(key, sf);
    return sf;
  };
  /** @type {import('typescript').CompilerHost['getSourceFile']} */
  const getNullable = (fileName, langOrOptions, onError, shouldCreate) => {
    if (!isUpstreamDeclaration(fileName)) return getShared(fileName, langOrOptions, onError, shouldCreate);
    const text = host.readFile(fileName);
    if (text === undefined) return undefined;
    return ts.createSourceFile(fileName, rewriteNullable(ts, fileName, text), langOrOptions);
  };
  const realHost = Object.assign(Object.create(host), { getSourceFile: getShared });
  const nullableHost = Object.assign(Object.create(host), { getSourceFile: getNullable });
  const real = ts.createProgram({ rootNames, options, host: realHost });
  const nullable = ts.createProgram({ rootNames, options, host: nullableHost });
  return { real, nullable, host };
}
