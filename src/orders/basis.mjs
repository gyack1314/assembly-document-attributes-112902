// 订单事实快照：把一次求解结果转成可复验、可比较的签发依据。
import { hashValue } from '../boml/facts.mjs';

// 从运行结果提取与业务相关的单元赋值（不含内部数值临时量）。
export function selectionFromRun(runResult) {
  const selection = {};
  const source = runResult.assignments ?? runResult.options?.[0]?.assignment;
  if (!source) return selection;
  for (const [cell, value] of source) {
    selection[cell] = value;
  }
  for (const [cell, value] of runResult.numericValues ?? []) {
    if (value !== undefined) selection[cell] = value;
  }
  return selection;
}

// 签发依据：单元选择 + 所依赖事实的哈希 + 程序来源。
// pinnedCells 记录负责人真正拍板的单元（多解释方案中的选择），复验时只固定这些。
export function buildBasis({ orderId, variant, selection, factHashes, programName, chosenOption = null, pinnedCells = [] }) {
  return {
    orderId,
    variant,
    programName: programName ?? 'program.bom',
    selection: sortObject(selection),
    pinnedCells: [...pinnedCells].sort(),
    factHashes: sortObject(factHashes ?? {}),
    chosenOption,
    basisHash: null,
  };
}

export function sealBasis(basis) {
  const sealed = {
    ...basis,
    selection: sortObject(basis.selection),
    factHashes: sortObject(basis.factHashes),
    pinnedCells: [...(basis.pinnedCells ?? [])].sort(),
  };
  sealed.basisHash = hashValue({
    variant: sealed.variant,
    programName: sealed.programName,
    selection: sealed.selection,
    pinnedCells: sealed.pinnedCells,
    factHashes: sealed.factHashes,
  });
  return sealed;
}

export function orderRecord(basis, extra = {}) {
  return {
    order: basis.orderId,
    variant: basis.variant,
    issuedAt: extra.issuedAt ?? null,
    status: 'issued',
    selection: basis.selection,
    basis: sealBasis(basis),
    history: extra.history ?? [],
  };
}

function sortObject(object) {
  return Object.fromEntries(Object.entries(object ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}
