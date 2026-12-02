// 用料语言公共入口：编译、运行、订单复验。
// 下一条用料线只需要依赖这一个模块。
import { readFile } from 'node:fs/promises';
import { compileProgram } from './boml/compiler.mjs';
import { runVariant } from './boml/solver.mjs';
import { FactStore } from './boml/facts.mjs';
import { OrderLedger, validateOrder, impactQuery } from './orders/replay.mjs';
import { buildBasis, sealBasis, selectionFromRun, orderRecord } from './orders/basis.mjs';

export async function loadInputs(bomPath, factsPath) {
  const [source, factsText] = await Promise.all([
    readFile(bomPath, 'utf8'),
    readFile(factsPath, 'utf8'),
  ]);
  return { source, facts: JSON.parse(factsText) };
}

// 入口 1：编译
export async function compile(sourceOrPath, options = {}) {
  if (options.fromFile) {
    return compileProgram(sourceOrPath, options);
  }
  return compileProgram(sourceOrPath, options);
}

// 入口 2：运行（按变体求解；返回 unique/multiple/oscillating/unresolved/contradiction）
export function run(compiled, variant, options = {}) {
  const facts = options.facts instanceof FactStore ? options.facts : new FactStore(options.facts ?? {});
  return runVariant(compiled, variant, { ...options, facts });
}

export function runAll(compiled, options = {}) {
  const facts = options.facts instanceof FactStore ? options.facts : new FactStore(options.facts ?? {});
  const results = {};
  for (const variant of compiled.variants) {
    results[variant] = runVariant(compiled, variant, { ...options, facts });
  }
  return results;
}

// 入口 3：订单复验
export { OrderLedger, validateOrder, impactQuery, buildBasis, sealBasis, selectionFromRun, orderRecord, FactStore };

export const VERSION = '0.1.0';
