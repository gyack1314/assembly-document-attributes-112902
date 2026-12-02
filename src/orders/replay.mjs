// 订单事件重放与复验。
//
// 复验三类结论（对应需求）：
//   unchanged      仅显示层变化或无变化，可照原依据继续
//   interchangeable 选择仍可行、属合格替代，但需要负责人重新同意
//   incompatible   相邻订购件不再配套，原依据无法继续
//
// 事件序列（variants.json 的 events）：
//   preview / choose / issue / rename / revisePort / validate
import { FactStore, hashValue } from '../boml/facts.mjs';
import { runVariant } from '../boml/solver.mjs';
import { buildBasis, sealBasis, selectionFromRun } from './basis.mjs';

export class OrderLedger {
  constructor(initialFacts) {
    this.currentFacts = new FactStore(clone(initialFacts));
    this.renameLog = [];
    this.issued = new Map();
    this.drafts = new Map();
    this.eventLog = [];
  }

  applyEvent(event, context) {
    const [kind, ...args] = event;
    this.eventLog.push({ event, at: this.eventLog.length });
    switch (kind) {
      case 'preview':
        // ["preview", variant]
        return this.preview(args[0], context);
      case 'choose':
        // ["choose", variant, chosenValue]
        return this.choose(args[0], args[1], context);
      case 'issue':
        // ["issue", variant, orderId]
        return this.issue(args[1], args[0], context);
      case 'rename':
        // ["rename", canonicalId, displayName]
        return this.rename(args[0], args[1]);
      case 'revisePort':
        // ["revisePort", supplier, newPort]
        return this.revisePort(args[0], args[1]);
      case 'validate':
        // ["validate", orderId]
        return this.validate(args[0], context);
      default:
        throw new Error(`未知事件 ${kind}`);
    }
  }

  preview(variant, context) {
    const run = runVariant(context.compiled, variant, { facts: this.currentFacts });
    this.drafts.set(variant, { variant, run });
    return { kind: 'preview', variant, status: run.status };
  }

  choose(variant, chosenValue, context) {
    const previous = this.drafts.get(variant);
    const pins = choosePins(previous?.run, chosenValue);
    const run = runVariant(context.compiled, variant, {
      facts: this.currentFacts,
      pins,
    });
    this.drafts.set(variant, {
      variant,
      run,
      chosenValue,
      pinnedCells: Object.keys(pins),
    });
    if (run.status !== 'unique') {
      return { kind: 'choose', variant, status: run.status, note: '选择后仍非唯一解，需要进一步固定' };
    }
    return { kind: 'choose', variant, status: run.status, chosenValue, pinnedCells: Object.keys(pins) };
  }

  issue(orderId, variant, context) {
    const draft = this.drafts.get(variant);
    if (!draft || draft.run.status !== 'unique') {
      throw new Error(`变体 ${variant} 还没有唯一草稿，不能签发订单 ${orderId}`);
    }
    const run = draft.run;
    // 负责人通过 choose 拍板的单元；若没有 choose 步骤，则全部单元视为推导结果
    const pinnedCells = draft.pinnedCells ?? [];
    const basis = sealBasis(buildBasis({
      orderId,
      variant,
      selection: selectionFromRun(run),
      factHashes: run.factHashes,
      programName: context.compiled.sourceName,
      chosenOption: draft.chosenValue ?? null,
      pinnedCells,
    }));
    const record = {
      order: orderId,
      variant,
      status: 'issued',
      issuedAt: this.eventLog.length - 1,
      selection: basis.selection,
      basis,
    };
    this.issued.set(orderId, record);
    // 登记订单间邻接：共享任一单元的已签发订单互为相邻订购件
    record.adjacentOrders = [...this.issued.values()]
      .filter((other) => other.order !== orderId && sharesCell(other.selection, record.selection))
      .map((other) => other.order)
      .sort();
    for (const other of this.issued.values()) {
      if (other.order !== orderId && sharesCell(other.selection, record.selection)
        && !other.adjacentOrders.includes(orderId)) {
        other.adjacentOrders.push(orderId);
        other.adjacentOrders.sort();
      }
    }
    return { kind: 'issue', order: orderId, variant, basisHash: basis.basisHash };
  }

  // 显示名变化：只动别名层，规范 ID 与事实哈希都不变。
  rename(canonicalId, displayName) {
    const before = this.currentFacts.getDisplayName(canonicalId);
    this.currentFacts.rename(canonicalId, displayName);
    this.renameLog.push({ canonicalId, from: before, to: displayName });
    return { kind: 'rename', canonicalId, displayName };
  }

  // 目录事实修订（如供应商 Beacon 的推荐端口改为 thin）。
  revisePort(supplier, newPort) {
    const suppliers = this.currentFacts.data.suppliers;
    if (!suppliers || !suppliers[supplier]) {
      throw new Error(`供应商 ${supplier} 不存在，无法修订端口`);
    }
    const previous = suppliers[supplier].port;
    suppliers[supplier].port = newPort;
    return { kind: 'revisePort', supplier, from: previous, to: newPort };
  }

  validate(orderId, context) {
    const record = this.issued.get(orderId);
    if (!record) throw new Error(`订单 ${orderId} 尚未签发，无法复验`);
    return validateOrder(record, context.compiled, this.currentFacts, this.renameLog);
  }
}

// choose 事件给出一个业务值（如 wide）。只固定“有业务差异”的单元中取该值的那些，
// 其余单元仍由求解器根据约束推导，这样复验才能暴露真实的不配套。
function choosePins(run, chosenValue) {
  const pins = {};
  if (!run || run.status !== 'multiple') return pins;
  const differingCells = run.options[0].differences.map((difference) => difference.cell);
  for (const option of run.options) {
    const usesValue = [...option.assignment.values()].includes(chosenValue);
    if (!usesValue) continue;
    for (const cell of differingCells) {
      if (option.assignment.get(cell) === chosenValue) pins[cell] = chosenValue;
    }
  }
  return pins;
}

// ---------------------------------------------------------------------------
// 复验
// ---------------------------------------------------------------------------

export function validateOrder(record, compiled, currentFacts, renameLog = []) {
  const { basis, variant } = record;
  const factsView = currentFacts instanceof FactStore ? currentFacts : new FactStore(currentFacts);

  // 当前事实下的自然求解（不带历史固定值）
  const currentRun = runVariant(compiled, variant, { facts: factsView.view() });

  const factChanges = diffFactHashes(basis.factHashes, factsView);
  const renamedIds = new Set(renameLog.map((entry) => entry.canonicalId));

  // 用签发时的选择作为固定值重新求解：检验原选择是否仍是可行固定点
  const replay = runVariant(compiled, variant, {
    facts: factsView.view(),
    pins: pinsFromSelection(basis),
  });

  // 即使固定后求解变多解，也要判断原拍板值是否仍被当前某个可行方案包含：
  // 包含 -> 可互换但需重新同意；不包含 -> 不配套。
  const pinnedCells = basis.pinnedCells?.length ? basis.pinnedCells : Object.keys(basis.selection);
  const originalPinsContained = currentRun.status === 'multiple'
    ? currentRun.options.some((option) =>
      pinnedCells.every((cell) => option.assignment.get(cell) === basis.selection[cell]))
    : currentRun.status === 'unique'
      ? pinnedCells.every((cell) => currentRun.assignments.get(cell) === basis.selection[cell])
      : false;

  const selectionStillFeasible = replay.status === 'unique';
  const currentSelection = selectionStillFeasible
    ? selectionFromRun(replay)
    : currentRun.status === 'unique'
      ? selectionFromRun(currentRun)
      : null;

  const onlyDisplay = factChanges.length === 0;

  let classification;
  const reasons = [];

  if (selectionStillFeasible && selectionsEqual(currentSelection, basis.selection)) {
    classification = onlyDisplay ? 'unchanged' : 'interchangeable';
    if (onlyDisplay) {
      reasons.push('事实哈希未变；若有名称调整仅属显示层变化，可照原依据继续');
    } else {
      reasons.push('原选择在新事实下仍是可行固定点，但依据的事实已经变化，需要重新同意');
    }
  } else if (originalPinsContained) {
    classification = 'interchangeable';
    reasons.push('原供应商/尺寸仍被某个可行方案包含，但选择面已经变化，需要重新同意');
  } else {
    classification = 'incompatible';
    reasons.push('原选择在新事实下不再构成可行固定点，相邻订购件不再配套');
  }

  const affectedCells = diffSelection(basis.selection, currentSelection);
  const adjacent = record.adjacentOrders ?? [];

  return {
    kind: 'validation',
    order: record.order,
    variant,
    classification,
    reasons,
    selectionStillFeasible,
    currentStatus: currentRun.status,
    currentError: currentRun.error ?? null,
    factChanges,
    affectedCells,
    renamed: [...renamedIds],
    adjacentOrders: adjacent,
    replayedStatus: replay.status,
    replayedError: replay.error ?? null,
    canContinueOnOriginalBasis: classification === 'unchanged',
  };
}

// 复验固定值：只固定负责人拍板的单元；没有记录则回退到全部符号选择。
function pinsFromSelection(basis) {
  const pins = {};
  const cells = basis.pinnedCells?.length ? basis.pinnedCells : Object.keys(basis.selection);
  for (const cell of cells) {
    const value = basis.selection[cell];
    if (typeof value !== 'number' && value !== undefined) pins[cell] = value;
  }
  return pins;
}

function diffFactHashes(basisHashes, currentFacts) {
  const changes = [];
  for (const [path, oldHash] of Object.entries(basisHashes)) {
    const currentHash = currentFacts.has(path) ? hashValue(currentFacts.get(path)) : null;
    if (currentHash !== oldHash) {
      changes.push({
        fact: path,
        fromHash: oldHash,
        toHash: currentHash,
        deleted: currentHash === null,
      });
    }
  }
  return changes;
}

function selectionsEqual(a, b) {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function diffSelection(oldSelection, currentSelection) {
  if (!currentSelection) return Object.keys(oldSelection).map((cell) => ({ cell, from: oldSelection[cell], to: undefined }));
  const diffs = [];
  const keys = new Set([...Object.keys(oldSelection), ...Object.keys(currentSelection)]);
  for (const key of keys) {
    if (oldSelection[key] !== currentSelection[key]) {
      diffs.push({ cell: key, from: oldSelection[key], to: currentSelection[key] });
    }
  }
  return diffs;
}

// 两份选择是否共享任一单元（即是否存在相邻订购关系）。
function sharesCell(a, b) {
  const cellsA = new Set(Object.keys(a));
  return Object.keys(b).some((cell) => cellsA.has(cell));
}

// ---------------------------------------------------------------------------
// 变更扩散查询：哪个部件事实改变了哪些已办事项
// ---------------------------------------------------------------------------

export function impactQuery(ledger, context) {
  const report = [];
  for (const record of ledger.issued.values()) {
    const validation = validateOrder(record, context.compiled, ledger.currentFacts, ledger.renameLog);
    report.push({
      order: record.order,
      variant: record.variant,
      classification: validation.classification,
      canContinueOnOriginalBasis: validation.canContinueOnOriginalBasis,
      factChanges: validation.factChanges,
      affectedCells: validation.affectedCells,
      adjacentOrders: validation.adjacentOrders,
    });
  }
  return {
    kind: 'impactReport',
    total: report.length,
    unchanged: report.filter((item) => item.classification === 'unchanged').map((item) => item.order),
    interchangeable: report.filter((item) => item.classification === 'interchangeable').map((item) => item.order),
    incompatible: report.filter((item) => item.classification === 'incompatible').map((item) => item.order),
    orders: report,
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
