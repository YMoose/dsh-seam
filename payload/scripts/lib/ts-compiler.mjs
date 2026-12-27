// TypeScript 编译器统一抽象层（CompilerSession / CompiledProgram / 跨代值读取辅助）。
// 将 5.x/6.x 经典 Compiler API 与后续 7.1.2+ 原生 Compiler API 在以下五处的差异收口在单一边界内：
//   1. tsconfig 读取、解析与 references 路径展开；
//   2. 内存虚拟文件与跨版本双根模块解析（@deepseek-ai/* 定向环境根，其余走插件本地）；
//   3. Program / 双世界 Program 的构建、模块符号定位、诊断归一化与资源释放；
//   4. AST 遍历、修饰符读取与改名守卫；
//   5. Type / Symbol / Signature / Declaration 在属性与方法形态之间的差异。
//
// 当前提供经典内核后端（classic，5.x / 6.x）与原生内核后端（native，>= 7.1.2）。

import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SCOPE } from './env.mjs';

/** @typedef {typeof import('typescript')} TS */
/** @typedef {import('./ts-loader.mjs').CompilerBackend} CompilerBackend */
/** @typedef {import('./ts-loader.mjs').NativeTypeScriptBundle} NativeTypeScriptBundle */
/** @typedef {import('./ts-loader.mjs').LoadedTypeScript} LoadedTypeScript */
/**
 * @typedef {object} CompilerDiagnostic
 * @property {string | null} fileName 诊断所在文件绝对路径（全局/选项诊断为 null）
 * @property {import('typescript').SourceFile | null} file 诊断所在 SourceFile（无文件时为 null）
 * @property {number | undefined} start 起始字符偏移
 * @property {number} line 1-based 行号（无文件时为 0）
 * @property {number} code TypeScript 错误码
 * @property {number} category DiagnosticCategory
 * @property {string} message 展平后的诊断文本
 */
/**
 * @typedef {object} ParsedTsconfigResult
 * @property {import('typescript').CompilerOptions} options
 * @property {string[]} fileNames
 * @property {readonly import('typescript').ProjectReference[]} projectReferences
 * @property {{ stage: 'read' | 'parse', message: string } | null} error
 */
/**
 * @typedef {object} CreateProgramSpec
 * @property {string[]} rootNames
 * @property {import('typescript').CompilerOptions} options
 * @property {string} configDir
 * @property {import('./env.mjs').Environment} [env]
 * @property {ReadonlyMap<string, string>} [virtualFiles]
 */
/**
 * @typedef {object} CreateWorldProgramsSpec
 * @property {string[]} rootNames
 * @property {import('typescript').CompilerOptions} options
 * @property {string} [configDir]
 * @property {(fileName: string) => boolean} shouldRewrite
 * @property {(fileName: string, text: string) => string} rewriteText
 */
/**
 * @typedef {object} ResolveUpstreamFilesSpec
 * @property {readonly string[]} specs
 * @property {string} configDir
 * @property {import('typescript').CompilerOptions} options
 * @property {string} anchorFile
 * @property {import('./env.mjs').Environment} [env]
 */
/**
 * @typedef {object} CompiledProgram
 * @property {import('typescript').Program} raw
 * @property {import('typescript').TypeChecker} checker 惰性获取的 TypeChecker（先采集诊断再触发，避免 TS 顺序副作用）
 * @property {(fileName: string) => import('typescript').SourceFile | undefined} getSourceFile
 * @property {(fileName: string) => string} getCanonicalFileName
 * @property {(sf: import('typescript').SourceFile) => CompilerDiagnostic[]} getSyntacticDiagnostics
 * @property {(codeFiles: readonly import('typescript').SourceFile[]) => CompilerDiagnostic[]} getVerifyDiagnostics
 * @property {() => CompilerDiagnostic[]} getPreEmitErrorDiagnostics
 * @property {(spec: string, from: import('typescript').SourceFile, usage?: import('typescript').StringLiteralLike) => string | undefined} resolveModuleFileName
 * @property {(spec: string, from: import('typescript').SourceFile, usage?: import('typescript').StringLiteralLike) => import('typescript').Symbol | undefined} getModuleSymbol
 * @property {(spec: string, from: import('typescript').SourceFile) => import('typescript').Symbol | undefined} resolveRealModuleSymbol
 * @property {() => void} dispose
 */
/**
 * @typedef {object} CompilerSession
 * @property {true} __isCompilerSession
 * @property {CompilerBackend} backend
 * @property {string} version
 * @property {number} majorVersion
 * @property {TS} ts
 * @property {(configPath: string) => ParsedTsconfigResult} readAndParseConfigFile
 * @property {(fileName: string, text: string) => import('typescript').SourceFile} createSourceFile
 * @property {(fileName: string, text: string) => CompilerDiagnostic[]} checkSyntaxOnly
 * @property {(spec: ResolveUpstreamFilesSpec) => string[]} resolveUpstreamModuleFiles
 * @property {(spec: CreateProgramSpec) => CompiledProgram} createProgram
 * @property {(spec: CreateWorldProgramsSpec) => { real: CompiledProgram, nullable: CompiledProgram, dispose: () => void }} createWorldPrograms
 * @property {() => void} dispose
 */

const ENV_ANCHOR_BASENAME = '__dsh_seam_env_anchor__.mts';

/**
 * 判断路径是否位于目录之内（Windows 忽略大小写）。
 * @param {string} target
 * @param {string} dir
 */
function isWithinDir(target, dir) {
  const a = process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
  const b = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 过滤编译选项的 `paths`，移除指向 `@deepseek-ai/*` 的映射，保留插件内部别名（如 `@/*`）。
 * @param {import('typescript').MapLike<string[]> | undefined} paths
 * @returns {import('typescript').MapLike<string[]> | undefined}
 */
function stripUpstreamPaths(paths) {
  if (!paths) return undefined;
  /** @type {import('typescript').MapLike<string[]>} */
  const filtered = {};
  let count = 0;
  for (const [key, val] of Object.entries(paths)) {
    if (key === `${SCOPE}/*` || key.startsWith(`${SCOPE}/`)) continue;
    filtered[key] = val;
    count++;
  }
  return count > 0 ? filtered : undefined;
}

/**
 * 解析 tsconfig `references` 条目对应的配置文件路径（等价于经典 `ts.resolveProjectReferencePath`，不依赖编译器导出）。
 * @param {string} refPath
 * @returns {string}
 */
export function resolveProjectReferencePath(refPath) {
  return /\.json$/i.test(refPath) ? refPath : join(refPath, 'tsconfig.json');
}

/**
 * 读取节点上的修饰符列表（兼容经典 `ts.getModifiers` 与原生 7.1 `node.modifiers`）。
 * @param {TS} ts
 * @param {import('typescript').Node} node
 * @returns {readonly import('typescript').Modifier[]}
 */
export function getNodeModifiers(ts, node) {
  if (typeof ts.canHaveModifiers === 'function' && typeof ts.getModifiers === 'function') {
    return ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
  }
  const mods = /** @type {{ modifiers?: readonly import('typescript').ModifierLike[] }} */ (node).modifiers;
  if (!mods) return [];
  const isMod = /** @type {{ isModifier?: (m: import('typescript').ModifierLike) => m is import('typescript').Modifier }} */ (
    /** @type {unknown} */ (ts)
  ).isModifier;
  return typeof isMod === 'function' ? mods.filter(isMod) : /** @type {readonly import('typescript').Modifier[]} */ (mods);
}

/**
 * 判断属性签名是否带有可选 `?` 标记（兼容经典 `questionToken` 与原生 7.1 `postfixToken`）。
 * @param {TS} ts
 * @param {import('typescript').PropertySignature} node
 * @returns {boolean}
 */
export function hasQuestionToken(ts, node) {
  if (node.questionToken) return true;
  const postfix = /** @type {{ postfixToken?: { kind: number } }} */ (/** @type {unknown} */ (node)).postfixToken;
  return postfix?.kind === ts.SyntaxKind.QuestionToken;
}

/**
 * 遍历节点直接子节点（兼容经典 `ts.forEachChild` 与原生 7.1 `node.forEachChild`）。
 * @template T
 * @param {TS} ts
 * @param {import('typescript').Node} node
 * @param {(child: import('typescript').Node) => T | undefined} visit
 * @returns {T | undefined}
 */
export function forEachChildNode(ts, node, visit) {
  if (typeof ts.forEachChild === 'function') return ts.forEachChild(node, visit);
  return node.forEachChild(visit);
}

/**
 * @param {import('typescript').Type} type
 * @returns {boolean}
 */
export function typeIsUnion(type) {
  const native = /** @type {{ isUnionType?: () => boolean }} */ (/** @type {unknown} */ (type));
  return typeof native.isUnionType === 'function' ? native.isUnionType() : type.isUnion();
}

/**
 * @param {import('typescript').Type} type
 * @returns {boolean}
 */
export function typeIsIntersection(type) {
  const native = /** @type {{ isIntersectionType?: () => boolean }} */ (/** @type {unknown} */ (type));
  return typeof native.isIntersectionType === 'function' ? native.isIntersectionType() : type.isIntersection();
}

/**
 * @param {import('typescript').Type} type
 * @returns {boolean}
 */
export function typeIsUnionOrIntersection(type) {
  return typeIsUnion(type) || typeIsIntersection(type);
}

/**
 * @param {import('typescript').Type} type
 * @returns {type is import('typescript').InterfaceType}
 */
export function typeIsClassOrInterface(type) {
  return type.isClassOrInterface();
}

/**
 * 获取联合或交叉类型的成员列表（兼容经典 `type.types` 与原生 7.1 `type.getTypes()`）。
 * @param {import('typescript').Type} type
 * @returns {readonly import('typescript').Type[]}
 */
export function getUnionOrIntersectionTypes(type) {
  const native = /** @type {{ getTypes?: () => readonly import('typescript').Type[] }} */ (/** @type {unknown} */ (type));
  if (typeof native.getTypes === 'function') return native.getTypes();
  return /** @type {import('typescript').UnionOrIntersectionType} */ (type).types;
}

/**
 * 若为联合类型则返回其成员数组，否则返回 `[type]`。
 * @param {import('typescript').Type} type
 * @returns {readonly import('typescript').Type[]}
 */
export function typeMembers(type) {
  return typeIsUnion(type) ? getUnionOrIntersectionTypes(type) : [type];
}

/**
 * @param {import('typescript').Type} type
 * @returns {import('typescript').Symbol | undefined}
 */
export function typeSymbol(type) {
  return type.getSymbol();
}

/**
 * @param {import('typescript').Type} type
 * @returns {import('typescript').Symbol | undefined}
 */
export function typeAliasSymbol(type) {
  const native = /** @type {{ getAliasSymbol?: () => import('typescript').Symbol | undefined }} */ (/** @type {unknown} */ (type));
  return typeof native.getAliasSymbol === 'function' ? native.getAliasSymbol() : type.aliasSymbol;
}

/**
 * 若为泛型引用类型则返回目标泛型类型，否则返回自身（兼容经典 `type.target` 与原生 7.1 `type.getTarget()`）。
 * @param {TS} ts
 * @param {import('typescript').Type} type
 * @returns {import('typescript').Type}
 */
export function typeTarget(ts, type) {
  const ot = /** @type {import('typescript').ObjectType} */ (type);
  if (!(type.flags & ts.TypeFlags.Object) || !(ot.objectFlags & ts.ObjectFlags.Reference)) return type;
  const native = /** @type {{ getTarget?: () => import('typescript').Type }} */ (/** @type {unknown} */ (type));
  return typeof native.getTarget === 'function' ? native.getTarget() : /** @type {import('typescript').TypeReference} */ (type).target;
}

/**
 * 判断类型是否为 TypeScript 错误占位类型（兼容经典 `intrinsicName === 'error'` 与原生 7.1 `type.isErrorType()`）。
 * @param {TS} ts
 * @param {import('typescript').Type} type
 * @returns {boolean}
 */
export function typeIsError(ts, type) {
  const native = /** @type {{ isErrorType?: () => boolean }} */ (/** @type {unknown} */ (type));
  if (typeof native.isErrorType === 'function') return native.isErrorType();
  return !!(type.flags & ts.TypeFlags.Any) && /** @type {{ intrinsicName?: string }} */ (type).intrinsicName === 'error';
}

/**
 * 读取布尔字面量类型的布尔值（兼容经典 `intrinsicName` 与原生 7.1 `value`）。
 * @param {import('typescript').Type} type
 * @returns {boolean}
 */
export function booleanLiteralValue(type) {
  const v = /** @type {{ value?: unknown, intrinsicName?: string }} */ (type);
  if (typeof v.value === 'boolean') return v.value;
  return v.intrinsicName === 'true';
}

/**
 * 判断 BigInt 字面量类型是否为 0n（兼容经典 `PseudoBigInt` 与原生 7.1 `bigint`）。
 * @param {import('typescript').Type} type
 * @returns {boolean}
 */
export function isZeroBigIntLiteral(type) {
  const v = /** @type {{ value?: bigint | { base10Value?: string } }} */ (type).value;
  if (typeof v === 'bigint') return v === 0n;
  return v?.base10Value === '0';
}

/**
 * 获取签名参数列表。
 * @param {import('typescript').Signature} sig
 * @returns {readonly import('typescript').Symbol[]}
 */
export function signatureParameters(sig) {
  return sig.getParameters();
}

/**
 * 读取声明节点所在文件路径（兼容经典 `Declaration` 与原生 7.1 `NodeHandle.path`）。
 * @param {import('typescript').Declaration} decl
 * @returns {string}
 */
export function declarationFileName(decl) {
  const handle = /** @type {{ path?: string }} */ (/** @type {unknown} */ (decl));
  if (typeof handle.path === 'string') return handle.path;
  return decl.getSourceFile().fileName;
}

/**
 * 将声明对象解析为可遍历的 AST 节点（兼容经典 `Declaration` 与原生 7.1 `NodeHandle.resolve()`）。
 * @param {import('typescript').Declaration | undefined} decl
 * @returns {import('typescript').Declaration | undefined}
 */
export function resolveDeclaration(decl) {
  if (!decl) return undefined;
  const handle = /** @type {{ resolve?: () => import('typescript').Declaration | undefined }} */ (/** @type {unknown} */ (decl));
  return typeof handle.resolve === 'function' ? handle.resolve() : decl;
}

/**
 * @param {TS} ts
 * @param {import('typescript').Diagnostic} d
 * @param {import('typescript').SourceFile | null} [fallbackFile]
 * @returns {CompilerDiagnostic}
 */
function normalizeClassicDiagnostic(ts, d, fallbackFile = null) {
  const file = d.file ?? fallbackFile;
  const line = file ? file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1 : 0;
  return {
    fileName: file ? file.fileName : null,
    file,
    start: d.start,
    line,
    code: d.code,
    category: d.category,
    message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
  };
}

/**
 * 构造经典 CompilerHost：
 * - 本地模式：保留插件原配置目录与正常模块解析；
 * - 跨版本模式（`--upstream` / `--types-root`）：仅将 `@deepseek-ai/*` 重定向到 `env.envRoot`，
 *   仅对临时树下的 `node_modules/@deepseek-ai/` 保留符号链接，其余第三方包与插件别名走本地；
 * - 可选叠加内存虚拟文件（不写盘）。
 * @param {TS} ts
 * @param {string} configDir
 * @param {import('typescript').CompilerOptions} options
 * @param {import('./env.mjs').Environment} [env]
 * @param {ReadonlyMap<string, string>} [virtualFiles]
 * @returns {import('typescript').CompilerHost}
 */
function createClassicHost(ts, configDir, options, env, virtualFiles) {
  const base = ts.createCompilerHost(options, true);
  /** @type {import('typescript').CompilerHost} */
  let host;

  if (!env || env.mode === 'local') {
    host = Object.assign(Object.create(base), {
      getCurrentDirectory: () => configDir,
    });
  } else {
    const envAnchor = join(env.envRoot, ENV_ANCHOR_BASENAME);
    const envScopeDir = join(env.envRoot, 'node_modules', SCOPE);

    /** @type {import('typescript').CompilerOptions} */
    const envOptions = { ...options, preserveSymlinks: true };
    delete envOptions.paths;
    delete envOptions.baseUrl;
    delete envOptions.rootDirs;

    /** @type {import('typescript').CompilerOptions} */
    const localOptions = { ...options };
    const strippedPaths = stripUpstreamPaths(options.paths);
    if (strippedPaths) localOptions.paths = strippedPaths;
    else delete localOptions.paths;

    const envCache = ts.createModuleResolutionCache(env.envRoot, (f) => base.getCanonicalFileName(f), envOptions);
    const localCache = ts.createModuleResolutionCache(configDir, (f) => base.getCanonicalFileName(f), localOptions);

    host = Object.assign(Object.create(base), {
      getCurrentDirectory: () => configDir,
      realpath(/** @type {string} */ fileName) {
        // 仅对跨版本临时树中的 @deepseek-ai/* 保留符号链接，避免破坏本地 pnpm 第三方包的真实路径解析
        if (isWithinDir(fileName, envScopeDir)) return fileName;
        return base.realpath ? base.realpath(fileName) : fileName;
      },
      resolveModuleNameLiterals(
        /** @type {readonly import('typescript').StringLiteralLike[]} */ literals,
        /** @type {string} */ containingFile,
        /** @type {import('typescript').ResolvedProjectReference | undefined} */ redirectedReference,
        /** @type {import('typescript').CompilerOptions} */ opts,
        /** @type {import('typescript').SourceFile} */ containingSourceFile,
      ) {
        const inEnvTree = isWithinDir(containingFile, env.envRoot);
        return literals.map((lit) => {
          const spec = lit.text;
          const mode = lit.parent ? ts.getModeForUsageLocation(containingSourceFile, lit, opts) : ts.ModuleKind.ESNext;
          if (spec.startsWith(`${SCOPE}/`)) {
            return ts.resolveModuleName(spec, envAnchor, envOptions, host, envCache, undefined, mode);
          }
          if (inEnvTree) {
            return ts.resolveModuleName(spec, containingFile, envOptions, host, envCache, redirectedReference, mode);
          }
          return ts.resolveModuleName(spec, containingFile, localOptions, host, localCache, redirectedReference, mode);
        });
      },
    });
  }

  if (!virtualFiles || virtualFiles.size === 0) return host;

  const prev = host;
  const canon = (/** @type {string} */ f) => prev.getCanonicalFileName(resolve(f));
  /** @type {Map<string, string>} */
  const byCanon = new Map();
  for (const [fileName, content] of virtualFiles) {
    byCanon.set(canon(fileName), content);
  }

  return Object.assign(Object.create(prev), {
    fileExists(/** @type {string} */ fileName) {
      return byCanon.has(canon(fileName)) ? true : prev.fileExists(fileName);
    },
    readFile(/** @type {string} */ fileName) {
      const hit = byCanon.get(canon(fileName));
      return hit !== undefined ? hit : prev.readFile(fileName);
    },
    getSourceFile(
      /** @type {string} */ fileName,
      /** @type {import('typescript').ScriptTarget | import('typescript').CreateSourceFileOptions} */ langOrOptions,
      /** @type {((message: string) => void) | undefined} */ onError,
      /** @type {boolean | undefined} */ shouldCreate,
    ) {
      const hit = byCanon.get(canon(fileName));
      if (hit !== undefined) return ts.createSourceFile(fileName, hit, langOrOptions);
      return prev.getSourceFile(fileName, langOrOptions, onError, shouldCreate);
    },
  });
}

/**
 * 包装经典 `ts.Program` 为统一的 `CompiledProgram` 接口。
 * @param {TS} ts
 * @param {import('typescript').Program} raw
 * @param {import('typescript').CompilerHost} host
 * @param {import('typescript').CompilerOptions} options
 * @returns {CompiledProgram}
 */
function wrapClassicProgram(ts, raw, host, options) {
  /** @type {import('typescript').TypeChecker | undefined} */
  let cachedChecker;
  const getChecker = () => {
    if (!cachedChecker) cachedChecker = raw.getTypeChecker();
    return cachedChecker;
  };

  /**
   * @param {string} spec
   * @param {import('typescript').SourceFile} from
   * @param {import('typescript').StringLiteralLike} [usage]
   * @returns {string | undefined}
   */
  const resolveModuleFileName = (spec, from, usage) => {
    /** @type {import('typescript').ResolvedModuleFull | undefined} */
    let resolved;
    if (typeof host.resolveModuleNameLiterals === 'function') {
      const lit = usage ?? ts.factory.createStringLiteral(spec);
      resolved = host.resolveModuleNameLiterals([lit], from.fileName, undefined, options, from, undefined)[0]?.resolvedModule;
    } else {
      const mode = usage ? raw.getModeForUsageLocation(from, usage) : ts.ModuleKind.ESNext;
      resolved = ts.resolveModuleName(spec, from.fileName, options, host, undefined, undefined, mode).resolvedModule;
    }
    return resolved?.resolvedFileName;
  };

  /**
   * @param {string} fileName
   * @returns {import('typescript').Symbol | undefined}
   */
  const symbolOfSourceFile = (fileName) => {
    const sf = raw.getSourceFile(fileName);
    if (!sf) return undefined;
    return getChecker().getSymbolAtLocation(sf) ?? /** @type {{ symbol?: import('typescript').Symbol }} */ (/** @type {unknown} */ (sf)).symbol;
  };

  return {
    raw,
    get checker() {
      return getChecker();
    },
    getSourceFile: (fileName) => raw.getSourceFile(fileName),
    getCanonicalFileName: (fileName) => host.getCanonicalFileName(fileName),
    getSyntacticDiagnostics: (sf) =>
      raw
        .getSyntacticDiagnostics(sf)
        .filter((d) => d.category === ts.DiagnosticCategory.Error)
        .map((d) => normalizeClassicDiagnostic(ts, d, sf)),
    getVerifyDiagnostics: (codeFiles) =>
      codeFiles.length === 0
        ? []
        : [
            ...raw.getOptionsDiagnostics(),
            ...raw.getGlobalDiagnostics(),
            ...codeFiles.flatMap((sf) => raw.getSemanticDiagnostics(sf)),
          ]
            .filter((d) => d.category === ts.DiagnosticCategory.Error)
            .map((d) => normalizeClassicDiagnostic(ts, d)),
    getPreEmitErrorDiagnostics: () =>
      ts
        .getPreEmitDiagnostics(raw)
        .filter((d) => d.category === ts.DiagnosticCategory.Error)
        .map((d) => normalizeClassicDiagnostic(ts, d)),
    resolveModuleFileName,
    getModuleSymbol(spec, from, usage) {
      if (usage) {
        const direct = getChecker().getSymbolAtLocation(usage);
        if (direct) return direct;
      }
      const resolvedFile = resolveModuleFileName(spec, from, usage);
      return resolvedFile ? symbolOfSourceFile(resolvedFile) : undefined;
    },
    resolveRealModuleSymbol(spec, from) {
      const resolvedFile = resolveModuleFileName(spec, from);
      return resolvedFile ? symbolOfSourceFile(resolvedFile) : undefined;
    },
    dispose() {},
  };
}

/**
 * 判断对象是否已是 `CompilerSession`。
 * @param {unknown} value
 * @returns {value is CompilerSession}
 */
export function isCompilerSession(value) {
  return Boolean(value && typeof value === 'object' && /** @type {{ __isCompilerSession?: unknown }} */ (value).__isCompilerSession === true);
}

/**
 * 基于已加载的经典 TypeScript 内核（5.x / 6.x）构造 `CompilerSession`。
 * @param {TS} ts
 * @returns {CompilerSession}
 */
function createClassicCompilerSession(ts) {
  const majorVersion = Number((ts.versionMajorMinor ?? ts.version).split('.')[0]);

  return {
    __isCompilerSession: true,
    backend: 'classic',
    version: ts.version,
    majorVersion,
    ts,

    readAndParseConfigFile(configPath) {
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      if (read.error) {
        return {
          options: {},
          fileNames: [],
          projectReferences: [],
          error: { stage: 'read', message: ts.flattenDiagnosticMessageText(read.error.messageText, ' ') },
        };
      }
      const configDir = dirname(configPath);
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, configDir, undefined, configPath);
      // TS18003（No inputs were found）允许存在：solution-style tsconfig.json（files: [] + references）或纯 manifest 插件合法
      const errors = parsed.errors.filter((d) => d.code !== 18003);
      if (errors.length > 0) {
        return {
          options: parsed.options,
          fileNames: parsed.fileNames,
          projectReferences: parsed.projectReferences ?? [],
          error: { stage: 'parse', message: ts.flattenDiagnosticMessageText(errors[0].messageText, ' ') },
        };
      }
      return {
        options: parsed.options,
        fileNames: parsed.fileNames,
        projectReferences: parsed.projectReferences ?? [],
        error: null,
      };
    },

    createSourceFile(fileName, text) {
      return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
    },

    checkSyntaxOnly(fileName, text) {
      const check = ts.transpileModule(text, {
        fileName,
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
      });
      return (check.diagnostics ?? [])
        .filter((d) => d.category === ts.DiagnosticCategory.Error)
        .map((d) => normalizeClassicDiagnostic(ts, d));
    },

    resolveUpstreamModuleFiles({ specs, configDir, options, anchorFile, env }) {
      if (specs.length === 0) return [];
      const host = createClassicHost(ts, configDir, options, env);
      const dummySf = ts.createSourceFile(anchorFile, '', ts.ScriptTarget.Latest, true);
      /** @type {Set<string>} */
      const out = new Set();
      for (const spec of specs) {
        /** @type {import('typescript').ResolvedModuleFull | undefined} */
        let resolved;
        if (typeof host.resolveModuleNameLiterals === 'function') {
          const lit = ts.factory.createStringLiteral(spec);
          resolved = host.resolveModuleNameLiterals([lit], anchorFile, undefined, options, dummySf, undefined)[0]?.resolvedModule;
        } else {
          resolved = ts.resolveModuleName(spec, anchorFile, options, host, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
        }
        if (resolved?.resolvedFileName && resolved.resolvedFileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/')) {
          out.add(resolved.resolvedFileName);
        }
      }
      return [...out].sort();
    },

    createProgram({ rootNames, options, configDir, env, virtualFiles }) {
      const host = createClassicHost(ts, configDir, options, env, virtualFiles);
      const raw = ts.createProgram({ rootNames, options, host });
      return wrapClassicProgram(ts, raw, host, options);
    },

    createWorldPrograms({ rootNames, options, configDir, shouldRewrite, rewriteText }) {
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
        if (!shouldRewrite(fileName)) return getShared(fileName, langOrOptions, onError, shouldCreate);
        const text = host.readFile(fileName);
        if (text === undefined) return undefined;
        return ts.createSourceFile(fileName, rewriteText(fileName, text), langOrOptions);
      };
      const realHost = Object.assign(Object.create(host), { getSourceFile: getShared });
      const nullableHost = Object.assign(Object.create(host), { getSourceFile: getNullable });
      const real = wrapClassicProgram(ts, ts.createProgram({ rootNames, options, host: realHost }), host, options);
      const nullable = wrapClassicProgram(ts, ts.createProgram({ rootNames, options, host: nullableHost }), host, options);
      return {
        real,
        nullable,
        dispose() {
          real.dispose();
          nullable.dispose();
        },
      };
    },

    dispose() {},
  };
}

/**
 * 将原生 7.1.2+ 的 `typescript/ast` 与 `typescript/sync` 组合为与经典 `ts` 兼容的 AST 守卫与枚举视图，
 * 并补齐 5 个在原生 AST 中改名的守卫别名。
 * @param {NativeTypeScriptBundle} native
 * @returns {TS}
 */
function buildNativeTsFacade(native) {
  const { sync, ast, version } = native;
  return /** @type {TS} */ (
    /** @type {unknown} */ (
      Object.assign({}, ast, sync, {
        version,
        versionMajorMinor: version.split('.').slice(0, 2).join('.'),
        isMethodSignature: ast.isMethodSignatureDeclaration,
        isParameter: ast.isParameterDeclaration,
        isPropertySignature: ast.isPropertySignatureDeclaration,
        isStringLiteralLike: ast.isStringLiteralLikeNode,
        isTypeAssertionExpression: ast.isTypeAssertion,
      })
    )
  );
}

/**
 * 将相对路径的 `typeRoots` / `baseUrl` / `paths` 锚定到 `configDir`，避免跨 cwd 调用时相对路径漂移。
 * @param {import('typescript').CompilerOptions} options
 * @param {string | undefined} configDir
 * @returns {Record<string, unknown>}
 */
function normalizeNativeCompilerOptions(options, configDir) {
  /** @type {Record<string, unknown>} */
  const out = { ...options };
  if (configDir) {
    if (Array.isArray(out.typeRoots)) {
      out.typeRoots = out.typeRoots.map((r) => (typeof r === 'string' ? resolve(configDir, r) : r));
    }
    if (typeof out.baseUrl === 'string' && out.baseUrl !== '') {
      out.baseUrl = resolve(configDir, out.baseUrl);
    }
    if (out.paths && typeof out.paths === 'object' && !out.pathsBasePath) {
      out.pathsBasePath = configDir;
    }
  }
  return out;
}

/**
 * 顺序执行多个清理函数，单项异常不阻断其余资源回收。
 * @param {...((() => void) | null | undefined)} fns
 */
function disposeAll(...fns) {
  for (const fn of fns) {
    if (!fn) continue;
    try {
      fn();
    } catch {
      // 清理阶段尽力而为
    }
  }
}

/**
 * 将原生 7.1.2+ Diagnostic 归一化为统一的 `CompilerDiagnostic`。
 * @param {Record<string, any>} sync
 * @param {any} d
 * @param {any} [raw]
 * @param {import('typescript').SourceFile | null} [fallbackFile]
 * @returns {CompilerDiagnostic}
 */
function normalizeNativeDiagnostic(sync, d, raw = null, fallbackFile = null) {
  const fileName = typeof d.fileName === 'string' && d.fileName !== '' ? d.fileName : (fallbackFile?.fileName ?? null);
  const file = fallbackFile ?? (fileName && raw ? (raw.getSourceFile(fileName) ?? null) : null);
  const start = typeof d.pos === 'number' ? d.pos : undefined;
  const line = d.startPosition && typeof d.startPosition.line === 'number' ? d.startPosition.line + 1 : 0;
  return {
    fileName,
    file,
    start,
    line,
    code: d.code,
    category: d.category,
    message: sync.flattenDiagnosticMessage(d, ' '),
  };
}

/**
 * 为跨版本模式（--upstream / --types-root）构造原生双根 ModuleResolver：
 * `@deepseek-ai/*` 与临时环境树内的导入走 envResolver（保留符号链接）；
 * 插件自身源码的其他导入与内部路径别名走 localResolver（剔除指向 `@deepseek-ai/*` 的 paths）。
 * @param {any} api
 * @param {Record<string, unknown>} normalizedOptions
 * @param {import('./env.mjs').Environment} env
 */
function createNativeDualResolver(api, normalizedOptions, env) {
  /** @type {Record<string, unknown>} */
  const envOptions = { ...normalizedOptions, preserveSymlinks: true };
  delete envOptions.paths;
  delete envOptions.pathsBasePath;
  delete envOptions.baseUrl;
  delete envOptions.rootDirs;
  delete envOptions.configFilePath;

  /** @type {Record<string, unknown>} */
  const localOptions = { ...normalizedOptions };
  const strippedPaths = stripUpstreamPaths(/** @type {import('typescript').MapLike<string[]> | undefined} */ (normalizedOptions.paths));
  if (strippedPaths) localOptions.paths = strippedPaths;
  else {
    delete localOptions.paths;
    delete localOptions.pathsBasePath;
  }

  const envResolver = api.createModuleResolver(envOptions);
  const localResolver = api.createModuleResolver(localOptions);
  const dualResolver = api.createModuleResolver(localOptions, {
    resolveModuleName(
      /** @type {string} */ moduleName,
      /** @type {string} */ containingDirectory,
      /** @type {number | undefined} */ resolutionMode,
      /** @type {{ snapshot?: unknown }} */ cbOpts,
    ) {
      let res;
      if (moduleName.startsWith(`${SCOPE}/`)) {
        res = envResolver.resolveModuleName(moduleName, env.envRoot, resolutionMode, cbOpts);
      } else if (isWithinDir(containingDirectory, env.envRoot)) {
        res = envResolver.resolveModuleName(moduleName, containingDirectory, resolutionMode, cbOpts);
      } else {
        res = localResolver.resolveModuleName(moduleName, containingDirectory, resolutionMode, cbOpts);
      }
      const rm = res?.resolvedModule;
      if (!rm?.resolvedFileName) return {};
      return {
        resolvedFileName: rm.resolvedFileName,
        originalPath: rm.originalPath,
        packageId: rm.packageId,
      };
    },
  });

  let disposed = false;
  return {
    resolver: dualResolver,
    programOptions: localOptions,
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeAll(
        () => dualResolver.dispose(),
        () => envResolver.dispose(),
        () => localResolver.dispose(),
      );
    },
  };
}

/**
 * 包装原生 7.1.2+ `Program` 为统一的 `CompiledProgram` 接口。
 * @param {any} api
 * @param {Record<string, any>} sync
 * @param {any} snapshot
 * @param {any} raw
 * @param {Record<string, unknown>} resolverOptions
 * @param {{ resolver: any, dispose: () => void } | null} dual
 * @returns {CompiledProgram}
 */
function wrapNativeProgram(api, sync, snapshot, raw, resolverOptions, dual) {
  /** @type {import('typescript').TypeChecker | undefined} */
  let cachedChecker;
  /** @returns {import('typescript').TypeChecker} */
  const getChecker = () => {
    if (!cachedChecker) cachedChecker = /** @type {import('typescript').TypeChecker} */ (raw.getProject().checker);
    return cachedChecker;
  };

  /** @type {any} */
  let localFallbackResolver = null;
  const getFallbackResolver = () => {
    if (dual) return dual.resolver;
    if (!localFallbackResolver) localFallbackResolver = api.createModuleResolver(resolverOptions);
    return localFallbackResolver;
  };

  /**
   * @param {string} spec
   * @param {import('typescript').SourceFile} from
   * @param {import('typescript').StringLiteralLike} [usage]
   * @returns {string | undefined}
   */
  const resolveModuleFileName = (spec, from, usage) => {
    if (usage) {
      const direct = raw.getResolvedModuleFromModuleSpecifier(usage, from.fileName);
      if (direct?.resolvedFileName) return direct.resolvedFileName;
    }
    const mode = usage ? raw.getModeForUsageLocation(from.fileName, usage) : sync.ModuleKind.ESNext;
    const fromProg = raw.getResolvedModule(from.fileName, spec, mode);
    if (fromProg?.resolvedFileName) return fromProg.resolvedFileName;
    const res = getFallbackResolver().resolveModuleName(spec, dirname(from.fileName), mode, { snapshot });
    return res?.resolvedModule?.resolvedFileName;
  };

  /**
   * @param {string} fileName
   * @returns {import('typescript').Symbol | undefined}
   */
  const symbolOfSourceFile = (fileName) => {
    const sf = raw.getSourceFile(fileName);
    if (!sf) return undefined;
    return getChecker().getSymbolAtLocation(sf) ?? api.getSymbol(sf);
  };

  let disposed = false;
  return {
    raw,
    get checker() {
      return getChecker();
    },
    getSourceFile: (fileName) => raw.getSourceFile(fileName),
    getCanonicalFileName: (fileName) => raw.getCanonicalFileName(fileName),
    getSyntacticDiagnostics: (sf) =>
      raw
        .getSyntacticDiagnostics(sf.fileName)
        .filter((/** @type {any} */ d) => d.category === sync.DiagnosticCategory.Error)
        .map((/** @type {any} */ d) => normalizeNativeDiagnostic(sync, d, raw, sf)),
    getVerifyDiagnostics: (codeFiles) =>
      codeFiles.length === 0
        ? []
        : [
            ...raw.getProgramDiagnostics(),
            ...raw.getGlobalDiagnostics(),
            ...raw.getSemanticDiagnostics(codeFiles.map((sf) => sf.fileName)),
          ]
            .filter((/** @type {any} */ d) => d.category === sync.DiagnosticCategory.Error)
            .map((/** @type {any} */ d) => normalizeNativeDiagnostic(sync, d, raw)),
    getPreEmitErrorDiagnostics: () =>
      [...raw.getProgramDiagnostics(), ...raw.getSyntacticDiagnostics(), ...raw.getGlobalDiagnostics(), ...raw.getSemanticDiagnostics()]
        .filter((/** @type {any} */ d) => d.category === sync.DiagnosticCategory.Error)
        .map((/** @type {any} */ d) => normalizeNativeDiagnostic(sync, d, raw)),
    resolveModuleFileName,
    getModuleSymbol(spec, from, usage) {
      if (usage) {
        const direct = getChecker().getSymbolAtLocation(usage);
        if (direct) return direct;
      }
      const resolvedFile = resolveModuleFileName(spec, from, usage);
      return resolvedFile ? symbolOfSourceFile(resolvedFile) : undefined;
    },
    resolveRealModuleSymbol(spec, from) {
      const resolvedFile = resolveModuleFileName(spec, from);
      return resolvedFile ? symbolOfSourceFile(resolvedFile) : undefined;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeAll(
        () => snapshot.dispose(),
        () => localFallbackResolver?.dispose(),
        () => dual?.dispose(),
      );
    },
  };
}

/**
 * 基于已加载的原生 TypeScript 7.1.2+ 内核构造 `CompilerSession`。
 * 本地操作使用纯 OS 文件系统（零 JS 回调），跨版本操作按需惰性拉起带选择性 `realpath` 的独立 API 实例；
 * 所有租约与 Go 进程均在 `dispose()` 时幂等回收。
 * @param {NativeTypeScriptBundle} native
 * @returns {CompilerSession}
 */
function createNativeCompilerSession(native) {
  const { sync, fs: tsfs, version } = native;
  const ts = buildNativeTsFacade(native);
  const majorVersion = Number(version.split('.')[0]);

  /** @type {any} */
  let localApi = null;
  /** @type {any} */
  let crossEnvApi = null;
  /** @type {string | null} */
  let activeEnvScopeDir = null;
  /** @type {Set<{ dispose: () => void }>} */
  const retainedSourceFiles = new Set();
  let disposed = false;

  const getLocalApi = () => {
    if (!localApi) localApi = new sync.API({ cwd: process.cwd() });
    return localApi;
  };

  /** @param {string} envScopeDir */
  const getCrossEnvApi = (envScopeDir) => {
    activeEnvScopeDir = envScopeDir;
    if (!crossEnvApi) {
      const { serverFS } = tsfs;
      crossEnvApi = new sync.API({
        cwd: process.cwd(),
        fs: {
          directoryExists: serverFS.useOS,
          fileExists: serverFS.useOS,
          getAccessibleEntries: serverFS.useOS,
          readFile: serverFS.useOS,
          stat: serverFS.useOS,
          writeFile: serverFS.noop,
          removeFile: serverFS.noop,
          realpath(/** @type {string} */ filePath) {
            return activeEnvScopeDir && isWithinDir(filePath, activeEnvScopeDir) ? serverFS.identity : serverFS.useOS;
          },
        },
      });
    }
    return crossEnvApi;
  };

  return {
    __isCompilerSession: true,
    backend: 'native',
    version,
    majorVersion,
    ts,

    readAndParseConfigFile(configPath) {
      const api = getLocalApi();
      const read = api.readConfigFile(configPath);
      if (read.error) {
        return {
          options: {},
          fileNames: [],
          projectReferences: [],
          error: { stage: 'read', message: sync.flattenDiagnosticMessage(read.error, ' ') },
        };
      }
      const parsed = api.parseJsonConfigFileContent(read.config, { configFileName: configPath });
      // TS18003（No inputs were found）允许存在：solution-style tsconfig.json（files: [] + references）或纯 manifest 插件合法
      const errors = (parsed.errors ?? []).filter((/** @type {any} */ d) => d.code !== 18003);
      if (errors.length > 0) {
        return {
          options: parsed.options ?? {},
          fileNames: parsed.fileNames ?? [],
          projectReferences: parsed.projectReferences ?? [],
          error: { stage: 'parse', message: sync.flattenDiagnosticMessage(errors[0], ' ') },
        };
      }
      return {
        options: parsed.options ?? {},
        fileNames: parsed.fileNames ?? [],
        projectReferences: parsed.projectReferences ?? [],
        error: null,
      };
    },

    createSourceFile(fileName, text) {
      const api = getLocalApi();
      const retained = api.createSourceFile(fileName, text);
      retainedSourceFiles.add(retained);
      return retained.sourceFile;
    },

    checkSyntaxOnly(fileName, text) {
      const api = getLocalApi();
      const check = api.transpileModule(text, {
        fileName,
        reportDiagnostics: true,
        compilerOptions: {
          module: sync.ModuleKind.ESNext,
          target: sync.ScriptTarget.ES2022,
          jsx: sync.JsxEmit.Preserve,
        },
      });
      return (check.diagnostics ?? [])
        .filter((/** @type {any} */ d) => d.category === sync.DiagnosticCategory.Error)
        .map((/** @type {any} */ d) => normalizeNativeDiagnostic(sync, d));
    },

    resolveUpstreamModuleFiles({ specs, configDir, options, anchorFile, env }) {
      if (specs.length === 0) return [];
      const isCrossEnv = Boolean(env && env.mode !== 'local');
      const api = isCrossEnv && env ? getCrossEnvApi(join(env.envRoot, 'node_modules', SCOPE)) : getLocalApi();
      const normalizedOptions = normalizeNativeCompilerOptions(options, configDir);
      const dual = isCrossEnv && env ? createNativeDualResolver(api, normalizedOptions, env) : null;
      const resolver = dual ? dual.resolver : api.createModuleResolver(normalizedOptions);
      const containingDir = dirname(anchorFile);
      try {
        /** @type {Set<string>} */
        const out = new Set();
        for (const spec of specs) {
          const res = resolver.resolveModuleName(spec, containingDir, sync.ModuleKind.ESNext);
          const fileName = res?.resolvedModule?.resolvedFileName;
          if (fileName && fileName.replace(/\\/g, '/').includes('/node_modules/@deepseek-ai/')) {
            out.add(fileName);
          }
        }
        return [...out].sort();
      } finally {
        if (dual) dual.dispose();
        else resolver.dispose();
      }
    },

    createProgram({ rootNames, options, configDir, env, virtualFiles }) {
      const isCrossEnv = Boolean(env && env.mode !== 'local');
      const api = isCrossEnv && env ? getCrossEnvApi(join(env.envRoot, 'node_modules', SCOPE)) : getLocalApi();
      const normalizedOptions = normalizeNativeCompilerOptions(options, configDir);
      const dual = isCrossEnv && env ? createNativeDualResolver(api, normalizedOptions, env) : null;
      try {
        const layer = virtualFiles && virtualFiles.size > 0 ? tsfs.createFileSystemLayer([...virtualFiles.entries()]) : undefined;
        const snapshot = api.createSnapshot({
          ...(layer ? { fileSystem: layer } : {}),
          createPrograms: [
            {
              rootFiles: rootNames,
              compilerOptions: dual ? dual.programOptions : normalizedOptions,
              ...(dual ? { options: { moduleResolver: dual.resolver } } : {}),
            },
          ],
        });
        const raw = snapshot.operation.createdPrograms[0];
        return wrapNativeProgram(api, sync, snapshot, raw, dual ? dual.programOptions : normalizedOptions, dual);
      } catch (err) {
        dual?.dispose();
        throw err;
      }
    },

    createWorldPrograms({ rootNames, options, configDir, shouldRewrite, rewriteText }) {
      const api = getLocalApi();
      const normalizedOptions = normalizeNativeCompilerOptions(options, configDir);
      const snapReal = api.createSnapshot({
        createPrograms: [{ rootFiles: rootNames, compilerOptions: normalizedOptions }],
      });
      const realRaw = snapReal.operation.createdPrograms[0];
      const real = wrapNativeProgram(api, sync, snapReal, realRaw, normalizedOptions, null);
      try {
        /** @type {[string, string][]} */
        const rewrittenEntries = [];
        for (const fileName of realRaw.getSourceFileNames()) {
          if (!shouldRewrite(fileName)) continue;
          const sf = realRaw.getSourceFile(fileName);
          if (!sf) continue;
          rewrittenEntries.push([fileName, rewriteText(fileName, sf.text)]);
        }
        const layer = rewrittenEntries.length > 0 ? tsfs.createFileSystemLayer(rewrittenEntries) : undefined;
        const snapNull = api.createSnapshot({
          ...(layer ? { fileSystem: layer } : {}),
          createPrograms: [{ rootFiles: rootNames, compilerOptions: normalizedOptions }],
        });
        const nullRaw = snapNull.operation.createdPrograms[0];
        const nullable = wrapNativeProgram(api, sync, snapNull, nullRaw, normalizedOptions, null);
        return {
          real,
          nullable,
          dispose() {
            disposeAll(
              () => nullable.dispose(),
              () => real.dispose(),
            );
          },
        };
      } catch (err) {
        real.dispose();
        throw err;
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      disposeAll(
        ...[...retainedSourceFiles].map((r) => () => r.dispose()),
        () => localApi?.close(),
        () => crossEnvApi?.close(),
      );
      retainedSourceFiles.clear();
      localApi = null;
      crossEnvApi = null;
      activeEnvScopeDir = null;
    },
  };
}

/**
 * 基于已加载的 TypeScript 内核（5.x / 6.x 经典内核或 >= 7.1.2 原生内核）构造统一 `CompilerSession`。
 * @param {TS | LoadedTypeScript | { ts: TS }} loadedOrTs
 * @returns {CompilerSession}
 */
export function createCompilerSession(loadedOrTs) {
  if (isCompilerSession(loadedOrTs)) return loadedOrTs;
  if ('native' in loadedOrTs && loadedOrTs.native) {
    return createNativeCompilerSession(loadedOrTs.native);
  }
  const ts = /** @type {TS} */ ('ts' in loadedOrTs && loadedOrTs.ts ? loadedOrTs.ts : loadedOrTs);
  return createClassicCompilerSession(ts);
}
