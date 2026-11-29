import type { Context, Fiber } from '@deepseek-ai/cordis';

export interface MockCall {
  readonly method: string;
  readonly args: unknown[];
}

export type MockService = Record<PropertyKey, unknown> & {
  readonly calls: MockCall[];
};

export type StubsMap = Record<string, Record<PropertyKey, unknown>>;

export interface MountOptions {
  config?: unknown;
  setup?: (root: Context) => void | Promise<void>;
  omit?: string[];
  stubs?: StubsMap;
  services?: string[];
}

export interface MountHandle {
  readonly root: Context;
  readonly fiber: Fiber;
  readonly mocks: Record<string, MockService>;
  emit(event: string, ...args: unknown[]): Promise<void>;
  parallel(event: string, ...args: unknown[]): Promise<void>;
  serial(event: string, ...args: unknown[]): Promise<unknown>;
  bail(event: string, ...args: unknown[]): unknown;
  waterfall(event: string, ...args: unknown[]): Promise<unknown>;
  dispose(): Promise<void>;
}

export interface SeamTestContext {
  readonly mountPlugin: typeof mountPlugin;
}

export type SeamTestFn = (ctx: SeamTestContext) => void | Promise<void>;

export interface SeamTestCase {
  readonly id: string;
  readonly fn: SeamTestFn;
}

export type TestRegisterFn = (name: string, fn: () => void | Promise<void>) => unknown;
export type DescribeRegisterFn = (name: string, fn: () => void) => unknown;

export interface RunSeamTestsOptions {
  plugin: unknown;
  tests?: readonly SeamTestCase[];
  root?: string;
  config?: unknown;
  setup?: (root: Context) => void | Promise<void>;
  stubs?: StubsMap;
  test?: TestRegisterFn;
  describe?: DescribeRegisterFn;
}

export declare function defineSeamTest(id: string, fn: SeamTestFn): SeamTestCase;
export declare function createMockService(name: string, stubs?: Record<PropertyKey, unknown>): MockService;
export declare function mountPlugin(plugin: unknown, options?: MountOptions): Promise<MountHandle>;
export declare function runSeamTests(options: RunSeamTestsOptions): void;
