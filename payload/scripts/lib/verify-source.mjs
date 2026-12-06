// 单独编译验证引擎：
// 按编译单元分别构造 ts.Program（skipLibCheck: true）直接校验插件源码，完成：
//   1. 源码语法错误前置门禁（exit 2）；
//   2. 全量类型诊断与 Context TS2339/TS2551 参照基线归因（已声明属性缺失 → exit 1；未声明属性 → 非阻断披露）；
//   3. 对照参照基线中的 nonNull 约束，在目标版本 ts.Program 上按精确 file:line 拦截上游非空字段变可空。

import { fieldPathKey, pathLabel } from './coupling.mjs';
import { createSourceVerifyHost, isPluginSourcePath } from './env.mjs';
import { UnverifiedError } from './errors.mjs';
import { createPathModel, resolveScriptDeclaredUpstreamFiles } from './path-model.mjs';
import { isDeclarationFile, relPath } from './sources.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {{ file: string, line: number, code: number, message: string, tsconfig: string | null }} CompileViolation */
/** @typedef {{ label: string, targetType: string, file: string, line: number }} NonNullViolation */
/** @typedef {{ module: string, interface: string, member: string, file: string, line: number }} LostAnchorViolation */
/** @typedef {{ name: string, files: string[] }} DisclosedContextProp */
/**
 * @typedef {object} SourceVerifyResult
 * @property {number} unitCount 实际编译的编译单元数（含源码文件）
 * @property {number} compiledFiles 参与编译的非 .d.ts 源文件数（去重）
 * @property {number} nonNullBaselineCount 参照基线中的 nonNull 约束条目数
 * @property {CompileViolation[]} compileViolations
 * @property {NonNullViolation[]} nonNullViolations
 * @property {LostAnchorViolation[]} lostAugmentationAnchorViolations
 * @property {DisclosedContextProp[]} undeclaredContextProps
 * @property {import('./path-model.mjs').LocalOnlyAugmentationSite[]} localOnlyAugmentations
 * @property {Map<string, string[]>} unitImports 每个编译单元（key 为 unit.tsconfigPath ?? '<default>'）的显式 @deepseek-ai/* 导入列表
 */

/**
 * 构造验证期编译选项：保留编译单元自身的严格度与环境选项，强制 noEmit 与 skipLibCheck，移除构建/增量产物标志。
 * @param {TS} ts
 * @param {'plugin' | 'tool'} tsSource
 * @param {import('typescript').CompilerOptions} base
 * @returns {import('typescript').CompilerOptions}
 */
function verifyCompilerOptionsFor(ts, tsSource, base) {
  /** @type {import('typescript').CompilerOptions} */
  const opts = { ...base };
  opts.noEmit = true;
  opts.skipLibCheck = true;
  // 回退至工具侧 TS 6.x 检查旧版 TS 5.x 配置（如 baseUrl）时，避免因工具侧内核升级引入 TS5101/TS5107 误报
  const major = Number(ts.versionMajorMinor.split('.')[0]);
  if (tsSource === 'tool' && major >= 6 && opts.ignoreDeprecations === undefined) {
    opts.ignoreDeprecations = '6.0';
  }
  delete opts.composite;
  delete opts.incremental;
  delete opts.tsBuildInfoFile;
  delete opts.emitDeclarationOnly;
  delete opts.declaration;
  delete opts.declarationMap;
  delete opts.declarationDir;
  delete opts.outDir;
  delete opts.outFile;
  delete opts.sourceMap;
  delete opts.inlineSourceMap;
  delete opts.inlineSources;
  delete opts.mapRoot;
  delete opts.sourceRoot;
  return opts;
}

/**
 * 在 AST 中查找覆盖诊断起始位置的最内层节点。
 * @param {TS} ts
 * @param {import('typescript').SourceFile} sf
 * @param {number} pos
 * @returns {import('typescript').Node | undefined}
 */
function findNodeAtPosition(ts, sf, pos) {
  /** @type {import('typescript').Node | undefined} */
  let best;
  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    if (pos < node.getStart(sf) || pos >= node.end) return;
    best = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return best;
}

/**
 * 判断一条 TS2339/TS2551 诊断是否落在 `@deepseek-ai/cordis` `Context` 属性访问上；
 * 若是则返回被访问的属性名，否则返回 null。
 * @param {TS} ts
 * @param {ReturnType<typeof createPathModel>} model
 * @param {import('typescript').Diagnostic} diag
 * @returns {string | null}
 */
function extractContextMissingProp(ts, model, diag) {
  if ((diag.code !== 2339 && diag.code !== 2551) || !diag.file || diag.start === undefined) return null;
  let cur = findNodeAtPosition(ts, diag.file, diag.start);
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.isPropertyAccessExpression(cur)) {
      if (diag.start >= cur.name.getStart(diag.file) && diag.start <= cur.name.end) {
        const recvType = model.checker.getTypeAtLocation(cur.expression);
        if (model.isContext(recvType)) return cur.name.text;
      }
      return null;
    }
    if (ts.isElementAccessExpression(cur)) {
      const arg = cur.argumentExpression;
      if (ts.isStringLiteralLike(arg) && diag.start >= arg.getStart(diag.file) && diag.start <= arg.end) {
        const recvType = model.checker.getTypeAtLocation(cur.expression);
        if (model.isContext(recvType)) return arg.text;
      }
      return null;
    }
    if (ts.isBindingElement(cur) && ts.isObjectBindingPattern(cur.parent)) {
      const key = cur.propertyName ?? cur.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && diag.start >= key.getStart(diag.file) && diag.start <= key.end) {
        const recvType = model.checker.getTypeAtLocation(cur.parent);
        if (model.isContext(recvType)) return key.text;
      }
      return null;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * 汇总参照基线中所有 `nonNull: true` 的路径键集合。
 * @param {import('./coupling.mjs').Snapshot} snapshot
 * @returns {Set<string>}
 */
function collectNonNullBaselineKeys(snapshot) {
  /** @type {Set<string>} */
  const keys = new Set();
  for (const entry of Object.values(snapshot.fieldPaths)) {
    for (const p of entry.paths) {
      if (p.nonNull) keys.add(fieldPathKey(entry.anchor, p.steps));
    }
  }
  return keys;
}

/**
 * 在目标版本 Program 上对照参照基线核对未受空值保护的直接读取字段是否变为可空。
 * @param {TS} ts
 * @param {ReturnType<typeof createPathModel>} model
 * @param {string} root
 * @param {import('typescript').SourceFile[]} codeFiles
 * @param {ReadonlySet<string>} nonNullKeys
 * @param {boolean} effectiveStrictNullChecks
 * @returns {NonNullViolation[]}
 */
function checkNonNullBaseline(ts, model, root, codeFiles, nonNullKeys, effectiveStrictNullChecks) {
  if (nonNullKeys.size === 0 || codeFiles.length === 0) return [];
  const {
    checker,
    pathOf,
    bindingPath,
    hasNullish,
    isAnyOrUnknown,
    isErrorType,
    isConstDecl,
    inOptionalChain,
    rootDeclarationOf,
    sourcePropertyTypeOfBinding,
    createNonNullConsumer,
    isHookCallee,
  } = model;

  /** @param {import('typescript').Node} node */
  const isNullishAtNode = (node) => {
    const t = checker.getTypeAtLocation(node);
    if (isAnyOrUnknown(t) || isErrorType(t)) return false;
    return hasNullish(t);
  };
  const { consumptionNeedsNonNull, aliasNeedsNonNull } = createNonNullConsumer(isNullishAtNode);

  /** @type {NonNullViolation[]} */
  const violations = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /**
   * @param {import('./coupling.mjs').Anchor} anchor
   * @param {import('./coupling.mjs').Step[]} steps
   * @param {import('typescript').Type} targetType
   * @param {import('typescript').SourceFile} sf
   * @param {import('typescript').Node} site
   */
  const record = (anchor, steps, targetType, sf, site) => {
    const file = relPath(root, sf.fileName);
    const line = sf.getLineAndCharacterOfPosition(site.getStart(sf)).line + 1;
    const label = pathLabel(anchor, steps);
    const typeStr = checker.typeToString(targetType);
    const key = `${file}:${line}\0${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ label, targetType: typeStr, file, line });
  };

  /**
   * 判断读取结果是否直接赋给带显式非空类型注解的变量声明（strictNullChecks 开启时 tsc 本身已报 TS2322）。
   * @param {import('typescript').Node} node
   */
  const hasExplicitNonNullVarAnnotation = (node) => {
    if (!effectiveStrictNullChecks) return false;
    let cur = node;
    while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
    const p = cur.parent;
    return !!(p && ts.isVariableDeclaration(p) && p.initializer === cur && p.type);
  };

  for (const sf of codeFiles) {
    /** @param {import('typescript').Node} node */
    const visit = (node) => {
      if (
        (ts.isPropertyAccessExpression(node) || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))) &&
        !isHookCallee(node) &&
        !inOptionalChain(node)
      ) {
        const r = pathOf(node);
        if (r && r.steps.length > 0 && nonNullKeys.has(fieldPathKey(r.anchor, r.steps))) {
          if (!hasExplicitNonNullVarAnnotation(node) && consumptionNeedsNonNull(node, new Set())) {
            record(r.anchor, r.steps, checker.getTypeAtLocation(node), sf, node);
          }
        }
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.initializer) {
        const r = bindingPath(node);
        if (r && r.steps.length > 0 && nonNullKeys.has(fieldPathKey(r.anchor, r.steps))) {
          const owner = rootDeclarationOf(node);
          const annotated = !!(owner && ts.isVariableDeclaration(owner) && owner.type);
          const srcType = annotated ? sourcePropertyTypeOfBinding(node) : checker.getTypeAtLocation(node.name);
          if (srcType && !isAnyOrUnknown(srcType) && !isErrorType(srcType) && hasNullish(srcType)) {
            if (annotated) {
              if (!effectiveStrictNullChecks) {
                if (!ts.isIdentifier(node.name)) {
                  record(r.anchor, r.steps, srcType, sf, node);
                } else {
                  const annType = checker.getTypeAtLocation(node.name);
                  if (!hasNullish(annType) && !isAnyOrUnknown(annType)) {
                    record(r.anchor, r.steps, srcType, sf, node);
                  }
                }
              }
            } else if (!ts.isIdentifier(node.name)) {
              if (!effectiveStrictNullChecks) {
                record(r.anchor, r.steps, srcType, sf, node);
              }
            } else {
              const mutable = !!(owner && ts.isVariableDeclaration(owner) && !isConstDecl(owner));
              if (mutable || aliasNeedsNonNull(node.name, new Set())) {
                record(r.anchor, r.steps, srcType, sf, node);
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return violations;
}

/**
 * 对插件包的全部编译单元分别执行源码单独编译、Context TS2339 归因与 nonNull 基线核对。
 * @param {object} params
 * @param {TS} params.ts
 * @param {'plugin' | 'tool'} [params.tsSource]
 * @param {import('./env.mjs').Environment} params.env
 * @param {string} params.root
 * @param {import('./sources.mjs').CompileUnit[]} params.units
 * @param {import('./coupling.mjs').Snapshot} params.snapshot
 * @param {ReadonlySet<string>} params.ambientModules
 * @param {import('./extract.mjs').ScanResult['unitPrograms']} [params.reusablePrograms]
 * @returns {SourceVerifyResult}
 */
export function verifyCompileUnits(params) {
  const { ts, tsSource = 'plugin', env, root, units, snapshot, ambientModules, reusablePrograms } = params;
  const declaredContextProps = new Set(snapshot.contextProperties.declared);
  const nonNullKeys = collectNonNullBaselineKeys(snapshot);
  /** @type {Set<string>} */
  const baselineAnchoredKeys = new Set();
  for (const g of snapshot.anchoredAugmentations ?? []) {
    for (const m of g.members) baselineAnchoredKeys.add(`${g.file}\0${g.module}\0${g.interface}\0${m}`);
  }

  /** @type {CompileViolation[]} */
  const compileViolations = [];
  /** @type {Set<string>} */
  const compileSeen = new Set();
  /** @type {NonNullViolation[]} */
  const nonNullViolations = [];
  /** @type {Set<string>} */
  const nonNullSeen = new Set();
  /** @type {LostAnchorViolation[]} */
  const lostAugmentationAnchorViolations = [];
  /** @type {Set<string>} */
  const lostAnchorSeen = new Set();
  /** @type {Map<string, Set<string>>} */
  const disclosedUndeclared = new Map();
  /** @type {Set<string>} */
  const targetAnchoredKeys = new Set();
  /** @type {import('./path-model.mjs').LocalOnlyAugmentationSite[]} */
  const rawLocalOnlyAugmentations = [];
  /** @type {import('./path-model.mjs').LocalOnlyAugmentationSite[]} */
  const localOnlyAugmentations = [];
  /** @type {Set<string>} */
  const localOnlySeen = new Set();
  /** @type {Set<string>} */
  const compiledFileSet = new Set();
  /** @type {Map<string, string[]>} */
  const unitImports = new Map();
  let unitCount = 0;

  for (const unit of units) {
    const unitKey = unit.tsconfigPath ?? '<default>';
    if (unit.files.length === 0) {
      unitImports.set(unitKey, []);
      continue;
    }

    const reusable = env.mode === 'local' ? reusablePrograms?.get(unitKey) : undefined;
    const canReuse = Boolean(reusable && reusable.effectiveStrictNullChecks);
    const options = canReuse ? /** @type {NonNullable<typeof reusable>} */ (reusable).options : verifyCompilerOptionsFor(ts, tsSource, unit.options);
    const host = canReuse ? /** @type {NonNullable<typeof reusable>} */ (reusable).host : createSourceVerifyHost(ts, env, unit.configDir, options);
    const extraUpstreamFiles = canReuse
      ? []
      : resolveScriptDeclaredUpstreamFiles(ts, host, options, unit.configDir, unit.declarationFiles, ambientModules);
    const rootNames = extraUpstreamFiles.length > 0 ? [...unit.files, ...extraUpstreamFiles] : unit.files;
    const program = canReuse ? /** @type {NonNullable<typeof reusable>} */ (reusable).program : ts.createProgram({ rootNames, options, host });

    /** @type {import('typescript').SourceFile[]} */
    const sourceFiles = [];
    for (const file of unit.files) {
      const sf = program.getSourceFile(file);
      if (!sf) throw new UnverifiedError(`源码未能载入单独编译 Program：${relPath(root, file)}`);
      sourceFiles.push(sf);
    }

    // 1. 语法错误前置门禁（exit 2），先于任何语义诊断
    for (const sf of sourceFiles) {
      const syn = program.getSyntacticDiagnostics(sf).filter((d) => d.category === ts.DiagnosticCategory.Error);
      if (syn.length > 0) {
        const d = syn[0];
        const line = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
        const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        throw new UnverifiedError(`源码语法错误：${relPath(root, sf.fileName)}:${line}（TS${d.code}: ${msg}）`, {
          hint: '请先修复源码语法错误后再运行 verify',
        });
      }
    }

    const codeFiles = sourceFiles.filter((sf) => !isDeclarationFile(sf.fileName));
    const model = createPathModel({
      ts,
      program,
      host,
      options,
      files: sourceFiles,
      ambientModules,
    });
    unitImports.set(unitKey, model.imports);
    const augMembers = model.collectAugmentationMembers(root);
    for (const item of augMembers.anchored) {
      targetAnchoredKeys.add(`${item.file}\0${item.module}\0${item.interface}\0${item.member}`);
    }
    for (const item of augMembers.localOnly) {
      rawLocalOnlyAugmentations.push(item);
    }

    if (codeFiles.length === 0) continue;
    unitCount++;
    for (const sf of codeFiles) compiledFileSet.add(relPath(root, sf.fileName));

    // 2. 语义与全局诊断 + Context TS2339/TS2551 归因
    /** @type {import('typescript').Diagnostic[]} */
    const diagnostics = [
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...codeFiles.flatMap((sf) => program.getSemanticDiagnostics(sf)),
    ].filter((d) => d.category === ts.DiagnosticCategory.Error);

    /** @type {Set<string>} */
    const unitErrorLines = new Set();
    for (const d of diagnostics) {
      const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      if (!d.file) {
        const key = `<global>\0${d.code}\0${message}`;
        if (!compileSeen.has(key)) {
          compileSeen.add(key);
          compileViolations.push({ file: unit.tsconfigRel ?? 'tsconfig.json', line: 0, code: d.code, message, tsconfig: unit.tsconfigRel });
        }
        continue;
      }
      if (!isPluginSourcePath(d.file.fileName, root) || isDeclarationFile(d.file.fileName)) continue;

      const missingCtxProp = extractContextMissingProp(ts, model, d);
      const rel = relPath(root, d.file.fileName);
      if (missingCtxProp !== null && !declaredContextProps.has(missingCtxProp)) {
        const set = disclosedUndeclared.get(missingCtxProp) ?? new Set();
        set.add(rel);
        disclosedUndeclared.set(missingCtxProp, set);
        continue;
      }

      const line = d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
      const key = `${rel}:${line}\0${d.code}\0${message}`;
      unitErrorLines.add(`${rel}:${line}`);
      if (!compileSeen.has(key)) {
        compileSeen.add(key);
        compileViolations.push({ file: rel, line, code: d.code, message, tsconfig: unit.tsconfigRel });
      }
    }

    // 3. nonNull 参照基线核对（插件关闭 strictNullChecks 时仅为此项临时开启 strictNullChecks Program）
    if (nonNullKeys.size > 0) {
      const effectiveSnc = options.strictNullChecks ?? Boolean(options.strict);
      let nnModel = model;
      let nnCodeFiles = codeFiles;
      if (!effectiveSnc) {
        const nnOptions = { ...options, strictNullChecks: true };
        const nnHost = createSourceVerifyHost(ts, env, unit.configDir, nnOptions);
        const nnProgram = ts.createProgram({ rootNames: unit.files, options: nnOptions, host: nnHost });
        const nnSourceFiles = unit.files.map((f) => nnProgram.getSourceFile(f)).filter((sf) => sf !== undefined);
        nnCodeFiles = nnSourceFiles.filter((sf) => !isDeclarationFile(sf.fileName));
        nnModel = createPathModel({
          ts,
          program: nnProgram,
          host: nnHost,
          options: nnOptions,
          files: nnSourceFiles,
          ambientModules,
        });
      }
      const nnHits = checkNonNullBaseline(ts, nnModel, root, nnCodeFiles, nonNullKeys, effectiveSnc);
      for (const hit of nnHits) {
        // 同行若已触发 tsc 编译报错（如 TS18048 / TS2322），避免重复计数
        if (unitErrorLines.has(`${hit.file}:${hit.line}`)) continue;
        const key = `${hit.file}:${hit.line}\0${hit.label}`;
        if (!nonNullSeen.has(key)) {
          nonNullSeen.add(key);
          nonNullViolations.push(hit);
        }
      }
    }
  }

  // 按「声明所在文件 + 模块#接口.成员」跨编译单元聚合本地 declare module 扩展成员（方案 B）：
  // 同一文件在包含它的任一编译单元仍存在上游声明锚定即不报丢失；另一单元独立文件中的未锚定声明不被遮蔽；
  // 若该文件内的该成员在全包失去上游定义且参照基线记录过上游锚定，则判上游删字段（exit 1）
  for (const item of rawLocalOnlyAugmentations) {
    const fileMemberKey = `${item.file}\0${item.module}\0${item.interface}\0${item.member}`;
    if (targetAnchoredKeys.has(fileMemberKey)) continue;
    if (baselineAnchoredKeys.has(fileMemberKey)) {
      const lossKey = `${fileMemberKey}\0${item.line}`;
      if (!lostAnchorSeen.has(lossKey)) {
        lostAnchorSeen.add(lossKey);
        lostAugmentationAnchorViolations.push(item);
      }
      continue;
    }
    if (!localOnlySeen.has(fileMemberKey)) {
      localOnlySeen.add(fileMemberKey);
      localOnlyAugmentations.push(item);
    }
  }

  /** @type {DisclosedContextProp[]} */
  const undeclaredContextProps = [...disclosedUndeclared.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, files]) => ({ name, files: [...files].sort() }));

  return {
    unitCount,
    compiledFiles: compiledFileSet.size,
    nonNullBaselineCount: nonNullKeys.size,
    compileViolations,
    nonNullViolations,
    lostAugmentationAnchorViolations,
    undeclaredContextProps,
    localOnlyAugmentations,
    unitImports,
  };
}
