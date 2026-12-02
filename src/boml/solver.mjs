// 运行期求解器。
//
// 语义要点（对应需求）：
// 1. 合法固定点：约束网络存在且仅存在一个一致赋值 -> status=unique。
// 2. 多个可行解释：存在多个有业务差异的固定点 -> status=multiple，
//    返回 options 交给负责人选择，绝不擅自挑选默认供应商。
// 3. 循环：活动依赖图的强连通分量无法收敛时报告 oscillating，并给出环上单元；
//    未知材料来源一律记为 unresolved，绝不用默认值断环。
// 4. 变体隔离：求解只使用该变体编译后的活动语句，另一变体的环不影响本变体。
import { RuntimeError } from './errors.mjs';
import { FactStore, classifySymbol, hashValue } from './facts.mjs';

const MAX_OPTIONS = 20;

export function runVariant(compiled, variantName, runOptions = {}) {
  const config = compiled.perVariant.get(variantName);
  if (!config) {
    throw new RuntimeError(`未知变体 ${variantName}`, { code: 'unknown-variant' });
  }
  const facts = runOptions.facts instanceof FactStore
    ? runOptions.facts
    : new FactStore(runOptions.facts ?? {});
  const kinds = runOptions.kinds ?? inferKinds(facts);
  const pins = normalizePins(runOptions.pins ?? {});
  const missing = new Map();

  const state = {
    compiled,
    variant: variantName,
    variantNames: new Set(compiled.variants),
    facts,
    kinds,
    pins,
    missing,
    nodeTable: compiled.nodeTable,
    statements: config.activeStatements,
    cells: buildCells(config.activeStatements),
    rules: buildRules(config.activeStatements),
  };

  const dependencyGraph = buildDependencyGraph(state.rules, state);
  const cycles = findCycles(dependencyGraph);

  const deferredKinds = new Set(['numeric', 'derived']);
  const finiteCells = [...state.cells.values()].filter((cell) => !deferredKinds.has(cell.domainKind));
  const numericCells = [...state.cells.values()].filter((cell) => deferredKinds.has(cell.domainKind));

  inferDomains(state, finiteCells);
  applyPins(state, finiteCells);

  // 必需目录为空：属于未知材料来源，必须显式报告，不能凭默认值继续。
  const emptyDomains = finiteCells.filter((cell) => cell.domain.length === 0);
  if (emptyDomains.length) {
    for (const cell of emptyDomains) {
      state.missing.set(`domain:${cell.id}`, cell.location);
    }
    return buildUnresolved(state, finiteCells, numericCells, cycles,
      `单元 ${emptyDomains.map((cell) => cell.id).join(', ')} 没有任何合格来源，未知材料来源不能用默认供应商断环`);
  }

  arcConsistency(state, finiteCells);

  // 纯数值程序（没有有限域单元）：没有符号选择问题，直接按拓扑求数值。
  if (finiteCells.length === 0) {
    const numericValues = evaluateNumericCells(state, numericCells, new Map());
    const failed = [...numericValues.values()].some((value) => value === undefined);
    return {
      kind: 'runResult',
      variant: variantName,
      status: failed ? 'contradiction' : 'unique',
      cells: state.cells,
      rules: state.rules,
      cycles,
      missingFacts: [...missing.keys()].sort(),
      factHashes: snapshotFactHashes(facts, config.externalRefs),
      assignments: new Map(),
      options: null,
      numericValues,
      aggregates: collectAggregates(numericCells, numericValues),
      tree: renderTree(state, new Map(), numericValues),
      error: failed ? '存在无法求值的数值单元' : null,
    };
  }

  const enumerated = enumerateSolutions(state, finiteCells);
  const numericValues = evaluateNumericCells(state, numericCells, enumerated.firstAssignment);

  const result = {
    kind: 'runResult',
    variant: variantName,
    status: null,
    cells: state.cells,
    rules: state.rules,
    cycles,
    missingFacts: [...missing.keys()].sort(),
    factHashes: snapshotFactHashes(facts, config.externalRefs),
    assignments: null,
    options: null,
    numericValues,
    aggregates: collectAggregates(numericCells, numericValues),
    tree: [],
  };

  if (!enumerated.solutions.length) {
    const code = missing.size ? 'unresolved' : cycles.length ? 'oscillating' : 'contradiction';
    result.status = code;
    result.error = describeFailure(code, cycles, missing);
    return result;
  }

  const distinct = deduplicateAssignments(enumerated.solutions);
  if (distinct.length > 1) {
    result.status = 'multiple';
    result.options = distinct.map((assignment, index) => ({
      id: `option-${index + 1}`,
      assignment,
      tree: renderTree(state, assignment, numericValues),
      differences: businessDifferences(distinct, finiteCells),
    }));
    return result;
  }

  result.status = 'unique';
  result.assignments = distinct[0];
  result.tree = renderTree(state, distinct[0], numericValues);
  return result;
}

// ---------------------------------------------------------------------------
// 单元与规则建模
// ---------------------------------------------------------------------------

function normalizePins(pins) {
  return new Map(Object.entries(pins));
}

function buildCells(statements) {
  const cells = new Map();
  const ensure = (node, attr, location) => {
    const id = `${node}.${attr}`;
    if (!cells.has(id)) {
      cells.set(id, { id, node, attr, domainKind: 'symbol', domain: [], definedBy: null, location });
    }
    return cells.get(id);
  };
  for (const statement of statements) {
    if (statement.kind === 'inherit') {
      const cell = ensure(statement.child, statement.childAttr, statement.location);
      cell.definedBy = { ruleId: ruleId(statement), type: 'inherit' };
    } else if (statement.kind === 'derive') {
      const cell = ensure(statement.node, statement.attr, statement.location);
      cell.definedBy = { ruleId: ruleId(statement), type: 'derive' };
      cell.domainKind = expressionDomainKind(statement.expr);
    } else if (statement.kind === 'choose') {
      const cell = ensure(statement.node, 'selection', statement.location);
      cell.definedBy = { ruleId: ruleId(statement), type: 'choose' };
      cell.domainKind = 'symbol';
    }
  }
  return cells;
}

function expressionDomainKind(expr) {
  if (expr.kind === 'literal') return expr.valueKind === 'number' ? 'numeric' : 'symbol';
  if (expr.kind === 'binary' || expr.kind === 'unary') return 'numeric';
  if (expr.kind === 'call' && expr.callee === 'sum') return 'numeric';
  // union 等纯派生符号不参与有限域枚举，在符号解确定后按拓扑求值
  if (expr.kind === 'call' && expr.callee === 'union') return 'derived';
  return 'symbol';
}

function ruleId(statement) {
  return `${statement.kind}@${statement.location.line}:${statement.location.column}`;
}

function buildRules(statements) {
  const rules = [];
  for (const statement of statements) {
    if (statement.kind === 'inherit') {
      rules.push({
        id: ruleId(statement),
        type: 'inherit',
        target: `${statement.child}.${statement.childAttr}`,
        source: `${statement.parent}.${statement.parentAttr}`,
        location: statement.location,
      });
    } else if (statement.kind === 'derive') {
      rules.push({
        id: ruleId(statement),
        type: 'derive',
        target: `${statement.node}.${statement.attr}`,
        expr: statement.expr,
        location: statement.location,
      });
    } else if (statement.kind === 'choose') {
      rules.push({
        id: ruleId(statement),
        type: 'choose',
        target: `${statement.node}.selection`,
        expr: statement.expr,
        location: statement.location,
      });
    }
  }
  return rules;
}

function buildDependencyGraph(rules, state) {
  const graph = new Map([...state.cells.keys()].map((id) => [id, new Set()]));
  for (const rule of rules) {
    if (!graph.has(rule.target)) graph.set(rule.target, new Set());
    const deps = rule.type === 'inherit'
      ? [rule.source]
      : collectCellDependencies(rule.expr, state);
    for (const dep of deps) {
      if (graph.has(dep)) graph.get(rule.target).add(dep);
    }
  }
  return graph;
}

function collectCellDependencies(expr, state) {
  const deps = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'ref') {
      const resolved = resolveHead(node.name, state);
      if (resolved.kind === 'cell') deps.add(resolved.id);
    }
    if (node.kind === 'member') {
      const head = memberHead(node);
      if (head && state.nodeTable.has(head)) {
        const cellId = flattenMember(node);
        if (state.cells.has(cellId)) deps.add(cellId);
      } else if (head) {
        // 裸单元（如 port）上的成员访问（port.supplier）：依赖该单元本身
        const resolved = resolveHead(head, state);
        if (resolved.kind === 'cell') deps.add(resolved.id);
      }
    }
    for (const key of ['condition', 'consequent', 'alternate', 'left', 'right', 'object', 'argument']) {
      if (node[key]) walk(node[key]);
    }
    for (const arg of node.args ?? []) walk(arg);
  };
  walk(expr);
  return [...deps];
}

// 裸标识符消歧：
// 内建词 > 当前变体名（字面量）> 已知枚举字面量 > 单元 > 部件 > 外部事实目录 > 未知来源
function resolveHead(name, state) {
  if (name === 'variant' || name === '$variant') return { kind: 'variant' };
  if (BUILTIN_NAMES.has(name)) return { kind: 'builtin' };
  if (name === state.variant) return { kind: 'literal', value: name };
  if (state.variantNames.has(name)) return { kind: 'literal', value: name };
  if (isEnumLiteral(name, state)) return { kind: 'literal', value: name };
  if (state.cells.has(name)) return { kind: 'cell', id: name };
  if (state.nodeTable.has(name)) {
    // 裸部件名：优先映射到该部件的 supply 单元（语言约定），否则取其任一单元
    const preferred = `${name}.supply`;
    if (state.cells.has(preferred)) return { kind: 'cell', id: preferred };
    const anyCell = [...state.cells.keys()].find((id) => id.startsWith(`${name}.`));
    return anyCell ? { kind: 'cell', id: anyCell } : { kind: 'node', id: name };
  }
  // 裸属性名（如 port）：在根节点上查找同名单元
  const rootCell = state.compiled.rootNodes
    .map((root) => `${root}.${name}`)
    .find((id) => state.cells.has(id));
  if (rootCell) return { kind: 'cell', id: rootCell };
  if (state.facts.has(name)) return { kind: 'fact', path: name };
  return { kind: 'unknown' };
}

function isEnumLiteral(name, state) {
  return state.kinds.supplier.has(name)
    || state.kinds.port.has(name)
    || state.kinds.plug.has(name);
}

const BUILTIN_NAMES = new Set(['spec', 'sum', 'union']);

// Tarjan 强连通分量，只返回真正的环（含自环）。
function findCycles(graph) {
  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlinks = new Map();
  const cycles = [];

  const strongConnect = (vertex) => {
    indices.set(vertex, index);
    lowlinks.set(vertex, index);
    index += 1;
    stack.push(vertex);
    onStack.add(vertex);

    for (const successor of graph.get(vertex) ?? []) {
      if (!indices.has(successor)) {
        strongConnect(successor);
        lowlinks.set(vertex, Math.min(lowlinks.get(vertex), lowlinks.get(successor)));
      } else if (onStack.has(successor)) {
        lowlinks.set(vertex, Math.min(lowlinks.get(vertex), indices.get(successor)));
      }
    }

    if (lowlinks.get(vertex) === indices.get(vertex)) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== vertex);
      const isCycle = component.length > 1 ||
        (component.length === 1 && (graph.get(component[0]) ?? new Set()).has(component[0]));
      if (isCycle) cycles.push(component.sort());
    }
  };

  for (const vertex of graph.keys()) {
    if (!indices.has(vertex)) strongConnect(vertex);
  }
  return cycles;
}

// ---------------------------------------------------------------------------
// 域推断
// ---------------------------------------------------------------------------

function inferKinds(facts) {
  const kinds = { supplier: new Set(), port: new Set(), plug: new Set() };
  const suppliers = facts.get('suppliers');
  if (isPlainObject(suppliers)) Object.keys(suppliers).forEach((id) => kinds.supplier.add(id));
  const portSupplier = facts.get('portSupplier');
  if (isPlainObject(portSupplier)) Object.keys(portSupplier).forEach((id) => kinds.port.add(id));
  const plugs = facts.get('plugs');
  if (isPlainObject(plugs)) {
    for (const list of Object.values(plugs)) {
      if (Array.isArray(list)) list.forEach((id) => kinds.plug.add(id));
    }
  }
  return kinds;
}

function inferDomains(state, finiteCells) {
  for (const cell of finiteCells) {
    if (cell.attr === 'supply' || cell.attr === 'supplier') {
      cell.domainKind = 'supplier';
      cell.domain = [...state.kinds.supplier].sort();
    } else if (cell.attr === 'port') {
      cell.domainKind = 'port';
      cell.domain = [...state.kinds.port].sort();
    } else if (cell.attr === 'selection') {
      cell.domainKind = 'plug';
      cell.domain = [...state.kinds.plug].sort();
    } else {
      cell.domainKind = 'symbol';
      cell.domain = collectSymbolCandidates(state, cell);
    }
  }
}

function collectSymbolCandidates(state, cell) {
  const values = new Set();
  for (const statement of state.statements) {
    if (statement.kind !== 'derive' || `${statement.node}.${statement.attr}` !== cell.id) continue;
    walkExpressions(statement.expr, (node) => {
      if (node.kind === 'literal' && typeof node.value === 'string') values.add(node.value);
    });
  }
  return [...values].sort();
}

function applyPins(state, finiteCells) {
  for (const cell of finiteCells) {
    if (!state.pins.has(cell.id)) continue;
    const pinned = state.pins.get(cell.id);
    if (!cell.domain.includes(pinned)) {
      throw new RuntimeError(
        `固定值 ${JSON.stringify(pinned)} 不在单元 ${cell.id} 的可行集合内`,
        { code: 'contradiction' },
      );
    }
    cell.domain = [pinned];
    cell.pinned = pinned;
  }
}

// ---------------------------------------------------------------------------
// 弧一致性（AC-3 风格）：先剪枝，尽早暴露矛盾
// ---------------------------------------------------------------------------

function arcConsistency(state, finiteCells) {
  const domains = new Map(finiteCells.map((cell) => [cell.id, new Set(cell.domain)]));
  const queue = [...state.rules];

  let iterations = 0;
  while (queue.length) {
    if (++iterations > 10000) break;
    const rule = queue.shift();
    const target = domains.get(rule.target);
    if (!target) continue;
    const beforeSize = target.size;
    const kept = [...target].filter((value) => hasSupport(state, rule, value, domains));
    if (kept.length === 0) {
      target.clear();
    } else {
      domains.set(rule.target, new Set(kept));
    }
    if (kept.length !== beforeSize) {
      for (const affected of state.rules) {
        if (affected === rule) continue;
        const deps = ruleDependencies(affected, state);
        if (deps.includes(rule.target)) queue.push(affected);
      }
    }
  }

  for (const cell of finiteCells) {
    cell.domain = [...(domains.get(cell.id) ?? [])].sort();
  }
}

function ruleDependencies(rule, state) {
  if (rule.type === 'inherit') return [rule.source];
  return collectCellDependencies(rule.expr, state);
}

function hasSupport(state, rule, targetValue, domains) {
  if (rule.type === 'inherit') {
    const sourceDomain = domains.get(rule.source);
    return !!sourceDomain && sourceDomain.has(targetValue);
  }
  if (rule.type === 'choose') {
    const portValues = evaluatePossible(state, rule.expr, domains);
    if (portValues === null) return true; // 依赖未解析，不提前剪枝
    for (const port of portValues) {
      const options = state.facts.get(`plugs.${port}`);
      if (Array.isArray(options) && options.includes(targetValue)) return true;
    }
    return false;
  }
  const dependencyIds = collectCellDependencies(rule.expr, state);
  return existsAssignment(state, rule.expr, dependencyIds, domains, (value) => value === targetValue);
}

function existsAssignment(state, expr, dependencyIds, domains, predicate) {
  const ids = dependencyIds.filter((id) => domains.has(id));
  let found = false;
  const assignment = new Map();

  const backtrack = (index) => {
    if (found) return;
    if (index === ids.length) {
      const value = evaluateExpression(expr, state, assignment);
      if (value !== undefined && predicate(value)) found = true;
      return;
    }
    const id = ids[index];
    for (const candidate of domains.get(id)) {
      assignment.set(id, candidate);
      backtrack(index + 1);
      if (found) return;
    }
  };
  backtrack(0);
  return found;
}

function evaluatePossible(state, expr, domains) {
  const dependencyIds = collectCellDependencies(expr, state);
  const values = new Set();
  const assignment = new Map();
  const ids = dependencyIds.filter((id) => domains.has(id));

  const backtrack = (index) => {
    if (index === ids.length) {
      const value = evaluateExpression(expr, state, assignment);
      if (value !== undefined) values.add(value);
      return;
    }
    const id = ids[index];
    for (const candidate of domains.get(id)) {
      assignment.set(id, candidate);
      backtrack(index + 1);
    }
  };
  backtrack(0);
  return values.size ? [...values] : null;
}

// ---------------------------------------------------------------------------
// 固定点枚举：回溯 + 完整赋值校验
// ---------------------------------------------------------------------------

function enumerateSolutions(state, finiteCells) {
  const domains = new Map(finiteCells.map((cell) => [cell.id, [...cell.domain]]));
  const ordered = orderCellsForSearch(finiteCells, state);
  const solutions = [];
  const assignment = new Map();

  const backtrack = (index) => {
    if (solutions.length >= MAX_OPTIONS) return;
    if (index === ordered.length) {
      if (isCompleteFixedPoint(state, assignment)) solutions.push(new Map(assignment));
      return;
    }
    const cell = ordered[index];
    for (const candidate of domains.get(cell.id)) {
      assignment.set(cell.id, candidate);
      if (partialConsistent(state, assignment)) backtrack(index + 1);
      assignment.delete(cell.id);
      if (solutions.length >= MAX_OPTIONS) return;
    }
  };
  backtrack(0);

  return { solutions, firstAssignment: solutions[0] ?? null };
}

function orderCellsForSearch(finiteCells, state) {
  const rules = state.rules;
  const byRule = new Map(rules.map((rule) => [rule.target, rule]));
  return [...finiteCells].sort((a, b) => {
    const da = byRule.has(a.id) ? ruleDependencies(byRule.get(a.id), state).length : 0;
    const db = byRule.has(b.id) ? ruleDependencies(byRule.get(b.id), state).length : 0;
    if (da !== db) return da - db;
    return a.id.localeCompare(b.id);
  });
}

function partialConsistent(state, assignment) {
  for (const rule of state.rules) {
    if (!assignment.has(rule.target)) continue;
    const targetValue = assignment.get(rule.target);
    if (rule.type === 'inherit') {
      if (assignment.has(rule.source) && assignment.get(rule.source) !== targetValue) return false;
      continue;
    }
    const deps = collectCellDependencies(rule.expr, state);
    if (!deps.every((id) => assignment.has(id))) continue;
    const evaluated = evaluateExpression(rule.expr, state, assignment);
    if (evaluated === undefined) return false;
    if (rule.type === 'choose') {
      const options = state.facts.get(`plugs.${evaluated}`);
      if (!Array.isArray(options) || !options.includes(targetValue)) return false;
    } else if (evaluated !== targetValue) {
      return false;
    }
  }
  return true;
}

function isCompleteFixedPoint(state, assignment) {
  for (const rule of state.rules) {
    const targetCell = state.cells.get(rule.target);
    // 延后求值单元（数值/union 派生）不参与有限域固定点判定
    if (targetCell && (targetCell.domainKind === 'numeric' || targetCell.domainKind === 'derived')) {
      continue;
    }
    const targetValue = assignment.get(rule.target);
    if (targetValue === undefined) return false;
    if (rule.type === 'inherit') {
      if (assignment.get(rule.source) !== targetValue) return false;
      continue;
    }
    const evaluated = evaluateExpression(rule.expr, state, assignment);
    if (evaluated === undefined) return false;
    if (rule.type === 'choose') {
      const options = state.facts.get(`plugs.${evaluated}`);
      if (!Array.isArray(options) || !options.includes(targetValue)) return false;
    } else if (evaluated !== targetValue) {
      return false;
    }
  }
  return true;
}

function deduplicateAssignments(assignments) {
  const seen = new Set();
  const distinct = [];
  for (const assignment of assignments) {
    const key = canonicalAssignment(assignment);
    if (!seen.has(key)) {
      seen.add(key);
      distinct.push(assignment);
    }
  }
  return distinct;
}

function canonicalAssignment(assignment) {
  return JSON.stringify([...assignment.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, value]) => [id, value]));
}

function businessDifferences(distinct, finiteCells) {
  const diffs = [];
  for (const id of finiteCells.map((cell) => cell.id).sort()) {
    const values = [...new Set(distinct.map((assignment) => assignment.get(id)))];
    if (values.length > 1) diffs.push({ cell: id, values: values.sort() });
  }
  return diffs;
}

// ---------------------------------------------------------------------------
// 表达式求值（在某个完整/部分赋值之上）
// ---------------------------------------------------------------------------

function evaluateExpression(expr, state, assignment) {
  const recordMissing = (factPath, location) => {
    if (!state.missing.has(factPath)) state.missing.set(factPath, location ?? null);
  };

  const evalNode = (node) => {
    if (node.kind === 'literal') return node.value;
    if (node.kind === 'ref') {
      const resolved = resolveHead(node.name, state);
      if (resolved.kind === 'variant') return state.variant;
      if (resolved.kind === 'literal') return resolved.value;
      if (resolved.kind === 'cell') {
        return assignment.has(resolved.id) ? assignment.get(resolved.id) : undefined;
      }
      if (resolved.kind === 'fact') return { __factRoot: resolved.path };
      if (resolved.kind === 'unknown') {
        state.missing.set(node.name, node.location);
      }
      return undefined; // 部件尚未求解，或未知来源
    }
    if (node.kind === 'member') return evalMember(node);
    if (node.kind === 'call') return evalCall(node);
    if (node.kind === 'if') {
      const condition = evalCondition(node.condition);
      if (condition === undefined) return undefined;
      return condition ? evalNode(node.consequent) : evalNode(node.alternate);
    }
    if (node.kind === 'compare') {
      const left = evalNode(node.left);
      const right = evalNode(node.right);
      if (left === undefined || right === undefined) return undefined;
      return node.op === '=' ? left === right : undefined;
    }
    if (node.kind === 'binary') {
      const left = evalNode(node.left);
      const right = evalNode(node.right);
      if (left === undefined || right === undefined) return undefined;
      return applyBinary(node.op, left, right);
    }
    if (node.kind === 'unary') {
      const value = evalNode(node.argument);
      if (value === undefined) return undefined;
      return node.op === '-' ? -value : value;
    }
    return undefined;
  };

  const evalCondition = (condition) => {
    if (condition.kind === 'compare') {
      const left = evalNode(condition.left);
      const right = evalNode(condition.right);
      if (left === undefined || right === undefined) return undefined;
      return left === right;
    }
    return evalNode(condition);
  };

  const evalMember = (node) => {
    const head = memberHead(node);
    // 部件成员：内部单元（符号单元在 assignment，数值单元在 numericLookup）
    if (head && state.nodeTable.has(head)) {
      const cellId = flattenMember(node);
      if (state.cells.has(cellId)) {
        if (assignment.has(cellId)) return assignment.get(cellId);
        if (state.numericLookup?.has(cellId)) return state.numericLookup.get(cellId);
        return undefined;
      }
      return undefined;
    }
    // 外部事实目录或值上的成员访问
    const object = evalNode(node.object);
    if (object === undefined) return undefined;
    if (isFactRoot(object)) {
      const factPath = `${object.__factRoot}.${node.member}`;
      if (!state.facts.has(factPath)) {
        recordMissing(factPath, node.location);
        return undefined;
      }
      const value = state.facts.get(factPath);
      return isPlainObject(value) ? { __factRoot: factPath } : value;
    }
    const kind = classifySymbol(object, state.kinds);
    if (kind === 'supplier') {
      const factPath = `suppliers.${object}.${node.member}`;
      if (!state.facts.has(factPath)) {
        recordMissing(factPath, node.location);
        return undefined;
      }
      const value = state.facts.get(factPath);
      return isPlainObject(value) ? { __factRoot: factPath } : value;
    }
    if (kind === 'port' && node.member === 'supplier') {
      const factPath = `portSupplier.${object}`;
      if (!state.facts.has(factPath)) {
        recordMissing(factPath, node.location);
        return undefined;
      }
      return state.facts.get(factPath);
    }
    recordMissing(memberPath(node), node.location);
    return undefined;
  };

  const evalCall = (node) => {
    if (node.callee === 'spec') {
      const supplier = evalNode(node.args[0]);
      if (supplier === undefined) return undefined;
      const factPath = `suppliers.${supplier}`;
      if (!state.facts.has(factPath)) {
        recordMissing(factPath, node.location);
        return undefined;
      }
      return { __factRoot: factPath };
    }
    if (node.callee === 'sum') {
      const values = node.args.map((arg) => evalNode(arg));
      if (values.some((value) => value === undefined)) return undefined;
      return values.reduce((total, value) => total + Number(value), 0);
    }
    if (node.callee === 'union') {
      const values = node.args.map((arg) => evalNode(arg));
      if (values.some((value) => value === undefined)) return undefined;
      return [...new Set(values.flatMap((value) => (Array.isArray(value) ? value : [value])))]
        .sort()
        .join(';');
    }
    return undefined;
  };

  return evalNode(expr);
}

function isFactRoot(value) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, '__factRoot');
}

function memberPath(node) {
  const parts = [];
  let current = node;
  while (current.kind === 'member') {
    parts.unshift(current.member);
    current = current.object;
  }
  if (current.kind === 'ref') parts.unshift(current.name);
  return parts.join('.');
}

function applyBinary(op, left, right) {
  switch (op) {
    case '+': return left + right;
    case '-': return left - right;
    case '*': return left * right;
    case '/': return left / right;
    default: return undefined;
  }
}

// ---------------------------------------------------------------------------
// 数值单元（重量/风险聚合）：有限域解确定后按拓扑求值
// ---------------------------------------------------------------------------

function evaluateNumericCells(state, numericCells, firstAssignment) {
  const assignment = firstAssignment ?? new Map();
  const values = new Map();
  state.numericLookup = values;
  const remaining = new Set(numericCells.map((cell) => cell.id));

  let progress = true;
  while (remaining.size && progress) {
    progress = false;
    for (const cellId of [...remaining]) {
      const rule = state.rules.find((candidate) => candidate.target === cellId);
      if (!rule) {
        remaining.delete(cellId);
        continue;
      }
      const deps = collectCellDependencies(rule.expr, state).filter((dep) => dep !== cellId);
      if (deps.some((dep) => remaining.has(dep))) continue;
      values.set(cellId, evaluateExpression(rule.expr, state, assignment));
      remaining.delete(cellId);
      progress = true;
    }
  }
  for (const cellId of remaining) values.set(cellId, undefined);
  return values;
}

function collectAggregates(numericCells, numericValues) {
  return numericCells.map((cell) => ({ cell: cell.id, value: numericValues.get(cell.id) ?? null }));
}

// ---------------------------------------------------------------------------
// 结果组装
// ---------------------------------------------------------------------------

function renderTree(state, assignment, numericValues) {
  const renderNode = (name) => {
    const node = state.nodeTable.get(name);
    const facts = {};
    for (const [id, value] of assignment ?? []) {
      const [nodeName, ...rest] = id.split('.');
      if (nodeName === name) facts[rest.join('.')] = value;
    }
    for (const [id, value] of numericValues ?? []) {
      const [nodeName, ...rest] = id.split('.');
      if (nodeName === name) facts[rest.join('.')] = value;
    }
    return { node: name, facts, children: node.children.map(renderNode) };
  };
  return state.compiled.rootNodes.map(renderNode);
}

// 事实快照：标准目录根 + 本次运行实际访问的事实路径。
// 目录根哈希能捕获任意深度的目录修订（如 suppliers.Beacon.port 变更）。
function snapshotFactHashes(facts, externalRefs) {
  const hashes = {};
  const roots = ['suppliers', 'portSupplier', 'plugs'];
  for (const root of roots) {
    if (facts.has(root)) hashes[root] = hashValue(facts.get(root));
  }
  for (const ref of externalRefs) {
    if (facts.has(ref) && !(ref in hashes)) hashes[ref] = hashValue(facts.get(ref));
  }
  for (const path of facts.accessedPaths) {
    if (!(path in hashes) && facts.has(path)) hashes[path] = hashValue(facts.get(path));
  }
  return hashes;
}

function buildUnresolved(state, finiteCells, numericCells, cycles, message) {
  const config = state.compiled.perVariant.get(state.variant);
  return {
    kind: 'runResult',
    variant: state.variant,
    status: 'unresolved',
    cells: state.cells,
    rules: state.rules,
    cycles,
    missingFacts: [...state.missing.keys()].sort(),
    factHashes: snapshotFactHashes(state.facts, config.externalRefs),
    assignments: null,
    options: null,
    numericValues: new Map(),
    aggregates: collectAggregates(numericCells, new Map()),
    tree: [],
    error: message,
  };
}

function describeFailure(code, cycles, missing) {
  if (code === 'oscillating') {
    return `约束在单元间来回变化，不存在稳定固定点；环：${cycles
      .map((cycle) => cycle.join(' -> '))
      .join(' | ')}`;
  }
  if (code === 'unresolved') {
    return `存在未知材料来源，不能用默认供应商断环；缺失事实：${[...missing.keys()].join(', ')}`;
  }
  return '约束网络不存在一致固定点';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function walkExpressions(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of ['condition', 'consequent', 'alternate', 'left', 'right', 'object', 'argument']) {
    if (node[key]) walkExpressions(node[key], visit);
  }
  for (const arg of node.args ?? []) walkExpressions(arg, visit);
}

function memberHead(memberNode) {
  let current = memberNode;
  while (current.kind === 'member') current = current.object;
  if (current.kind === 'call') return current.callee;
  if (current.kind === 'ref') return current.name;
  return null;
}

function flattenMember(node) {
  const parts = [];
  let current = node;
  while (current.kind === 'member') {
    parts.unshift(current.member);
    current = current.object;
  }
  if (current.kind === 'ref') parts.unshift(current.name);
  if (current.kind === 'call') parts.unshift(current.callee);
  return parts.join('.');
}
