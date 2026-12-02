// 编译器：把 BOML 源码编译为按变体裁剪过的结构化用料程序。
// 编译期负责：导入展开、when 门控判定（依赖在当前变体下是否真实存在）、
// 节点表与父子树、符号引用校验与外部事实引用收集。
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parse } from './parser.mjs';
import { CompileError } from './errors.mjs';
import { FactStore } from './facts.mjs';

const BUILTINS = new Set(['spec', 'sum', 'union']);
const GATE_WORDS = new Set(['variant', '$variant']);

export async function compileProgram(sourceOrPath, options = {}) {
  const loader = options.loader ?? defaultLoader;
  let source;
  let sourceName;
  let baseDir;
  if (options.fromFile) {
    sourceName = sourceOrPath;
    source = await loader(sourceOrPath);
    baseDir = dirname(sourceOrPath);
  } else {
    source = sourceOrPath;
    sourceName = options.sourceName ?? 'program.bom';
    baseDir = options.baseDir
      ?? (sourceName.includes('/') || isAbsolute(sourceName) ? dirname(sourceName) : process.cwd());
  }

  const program = parse(source, sourceName);
  const state = {
    loader,
    mergedStatements: [],
    seenImportPaths: new Set(),
    facts: options.facts instanceof FactStore ? options.facts : new FactStore(options.facts ?? {}),
  };
  await loadStatements(program.statements, baseDir, state);

  const variantNames = [];
  for (const statement of state.mergedStatements) {
    if (statement.kind === 'variant' && !variantNames.includes(statement.name)) {
      variantNames.push(statement.name);
    }
  }
  if (!variantNames.length) {
    throw new CompileError('用料程序至少要声明一个 variant', { source: sourceName });
  }

  const nodeOrder = [];
  const nodeTable = new Map();
  const ensureNode = (name) => {
    if (!nodeTable.has(name)) {
      nodeTable.set(name, { name, children: [], locations: [], implicit: false });
      nodeOrder.push(name);
    }
    return nodeTable.get(name);
  };
  for (const statement of state.mergedStatements) {
    if (statement.kind !== 'node') continue;
    const node = ensureNode(statement.name);
    node.implicit = false;
    node.locations.push(statement.location);
    for (const child of statement.children) {
      const childNode = ensureNode(child);
      childNode.implicit = true;
      if (!node.children.includes(child)) node.children.push(child);
    }
  }
  if (!nodeTable.size) {
    throw new CompileError('用料程序至少要声明一个 node', { source: sourceName });
  }

  validateTree(nodeTable, sourceName);
  validateReferences(state.mergedStatements, nodeTable, sourceName);

  const perVariant = new Map();
  for (const variant of variantNames) {
    const activeStatements = state.mergedStatements.filter(
      (statement) => statement.kind !== 'variant' && gateAllows(statement.when, variant),
    );
    const inactiveStatements = state.mergedStatements.filter(
      (statement) => statement.kind !== 'variant' && !gateAllows(statement.when, variant),
    );
    checkDuplicateCells(activeStatements, variant, sourceName);

    const externalRefs = collectExternalRefs(activeStatements, nodeTable, state.facts, variantNames);
    perVariant.set(variant, {
      variant,
      activeStatements,
      inactiveStatements,
      externalRefs,
      inactiveExternalRefs: collectExternalRefs(inactiveStatements, nodeTable, state.facts, variantNames),
      activeNodes: collectActiveNodes(activeStatements, nodeTable),
      missingFacts: externalRefs.filter((ref) => !state.facts.has(ref)),
    });
  }

  return {
    kind: 'compiledProgram',
    sourceName,
    variants: variantNames,
    nodeOrder,
    nodeTable,
    rootNodes: findRoots(nodeTable),
    perVariant,
    statements: state.mergedStatements,
    factPaths: state.facts.leafPaths(),
  };
}

async function loadStatements(statements, baseDir, state, inheritedWhen = null) {
  for (const statement of statements) {
    if (statement.kind !== 'import') {
      state.mergedStatements.push(inheritedWhen ? { ...statement, when: statement.when ?? inheritedWhen } : statement);
      continue;
    }
    const importPath = isAbsolute(statement.path) ? statement.path : resolve(baseDir, statement.path);
    if (state.seenImportPaths.has(importPath)) continue;
    state.seenImportPaths.add(importPath);
    let importedSource;
    try {
      importedSource = await state.loader(importPath);
    } catch (error) {
      throw new CompileError(`无法导入 ${statement.path}：${error.message}`, {
        location: statement.location,
      });
    }
    const imported = parse(importedSource, importPath);
    await loadStatements(imported.statements, dirname(importPath), state, statement.when ?? inheritedWhen);
  }
}

async function defaultLoader(path) {
  return readFile(path, 'utf8');
}

function validateTree(nodeTable, sourceName) {
  for (const node of nodeTable.values()) {
    for (const child of node.children) {
      if (!nodeTable.has(child)) {
        throw new CompileError(`部件 ${node.name} 依赖未声明的部件 ${child}`, {
          source: sourceName,
          location: node.locations[0],
        });
      }
      if (child === node.name) {
        throw new CompileError(`部件 ${node.name} 不能依赖自身`, {
          source: sourceName,
          location: node.locations[0],
        });
      }
    }
  }
  // 部件树不允许出现环（依赖方向的环意味着结构本身不成立；属性求解的环由运行期处理）
  const visiting = new Set();
  const done = new Set();
  const walk = (name, trail) => {
    if (visiting.has(name)) {
      throw new CompileError(`部件依赖出现结构环：${[...trail, name].join(' -> ')}`, {
        source: sourceName,
      });
    }
    if (done.has(name)) return;
    visiting.add(name);
    for (const child of nodeTable.get(name).children) {
      walk(child, [...trail, name]);
    }
    visiting.delete(name);
    done.add(name);
  };
  for (const name of nodeTable.keys()) walk(name, []);
}

function validateReferences(statements, nodeTable, sourceName) {
  for (const statement of statements) {
    if (statement.kind === 'inherit') {
      assertNode(statement.child, nodeTable, statement, sourceName);
      assertNode(statement.parent, nodeTable, statement, sourceName);
      if (!nodeTable.get(statement.parent).children.includes(statement.child)) {
        throw new CompileError(
          `inherit 语句的子部件 ${statement.child} 不属于父部件 ${statement.parent}`,
          { source: sourceName, location: statement.location },
        );
      }
    } else if (statement.kind === 'derive') {
      assertNode(statement.node, nodeTable, statement, sourceName);
      validateExpression(statement.expr, nodeTable, sourceName);
    } else if (statement.kind === 'choose') {
      assertNode(statement.node, nodeTable, statement, sourceName);
      validateExpression(statement.expr, nodeTable, sourceName);
    }
  }
}

function validateExpression(root, nodeTable, sourceName) {
  walkExpressions(root, (node) => {
    if (node.kind === 'call' && !BUILTINS.has(node.callee)) {
      throw new CompileError(`未知内建函数 ${node.callee}`, {
        source: sourceName,
        location: node.location,
      });
    }
    if (node.kind === 'member') {
      const head = memberHead(node);
      if (head && !BUILTINS.has(head) && !GATE_WORDS.has(head) && nodeTable.has(head)) {
        // node.attr 形式：部件存在，属性在运行期求解
      }
    }
    if (node.kind === 'ref' && !BUILTINS.has(node.name) && !GATE_WORDS.has(node.name)) {
      // 裸标识符：根节点属性（运行期解析）或外部事实目录（事实层解析）
      if (!nodeTable.has(node.name)) return;
    }
  });
}

function checkDuplicateCells(activeStatements, variant, sourceName) {
  const defined = new Map();
  for (const statement of activeStatements) {
    if (statement.kind !== 'inherit' && statement.kind !== 'derive') continue;
    const key = statement.kind === 'derive'
      ? `${statement.node}.${statement.attr}`
      : `${statement.child}.${statement.childAttr}`;
    if (defined.has(key)) {
      throw new CompileError(
        `变体 ${variant} 下单元 ${key} 被重复定义（inherit/derive 各只能定义一次）`,
        { source: sourceName, location: statement.location },
      );
    }
    defined.set(key, statement);
  }
}

function assertNode(name, nodeTable, statement, sourceName) {
  if (!nodeTable.has(name)) {
    throw new CompileError(`引用了未声明部件 ${name}`, {
      source: sourceName,
      location: statement.location,
    });
  }
}

function memberHead(memberNode) {
  let current = memberNode;
  while (current.kind === 'member') current = current.object;
  if (current.kind === 'call') return current.callee;
  if (current.kind === 'ref') return current.name;
  return null;
}

function walkExpressions(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of ['condition', 'consequent', 'alternate', 'left', 'right', 'object', 'argument']) {
    if (node[key]) walkExpressions(node[key], visit);
  }
  for (const arg of node.args ?? []) walkExpressions(arg, visit);
}

// when 门控：编译期判定一条语句在该变体下是否激活。
// 仅支持 variant 与字面量的等值比较，保证判定确定且可解释。
export function gateAllows(when, variant) {
  if (!when) return true;
  const left = evalGateSide(when.left, variant, when.location);
  const right = evalGateSide(when.right, variant, when.location);
  return left === right;
}

function evalGateSide(node, variant, location) {
  if (node.kind === 'literal') return node.value;
  if (node.kind === 'ref' && GATE_WORDS.has(node.name)) return variant;
  if (node.kind === 'member' && GATE_WORDS.has(memberHead(node))) return variant;
  if (node.kind === 'ref') return node.name; // 变体名等枚举字面量
  throw new CompileError('when 门控只允许 variant 与字面量比较', { location });
}

function collectExternalRefs(statements, nodeTable, facts, variantNames) {
  const variantSet = new Set(variantNames);
  const enumLiterals = collectEnumLiterals(facts);
  const refs = new Set();
  for (const statement of statements) {
    const roots = [];
    if (statement.kind === 'derive') roots.push(statement.expr);
    if (statement.kind === 'choose') roots.push(statement.expr);
    for (const root of roots) {
      walkExpressions(root, (node) => {
        if (node.kind === 'member') {
          const head = memberHead(node);
          // 仅当头部确实是事实目录时才算外部引用；部件/单元引用属于内部
          if (head && !BUILTINS.has(head) && !GATE_WORDS.has(head)
            && !nodeTable.has(head) && facts.has(head)) {
            refs.add(flattenMember(node));
          }
        } else if (
          node.kind === 'ref'
          && !BUILTINS.has(node.name)
          && !GATE_WORDS.has(node.name)
          && !nodeTable.has(node.name)
          && !variantSet.has(node.name)
          && !enumLiterals.has(node.name)
          && facts.has(node.name)
        ) {
          refs.add(node.name);
        }
      });
    }
  }
  return [...refs].sort();
}

function collectEnumLiterals(facts) {
  const literals = new Set();
  const suppliers = facts.get('suppliers');
  if (suppliers && typeof suppliers === 'object') Object.keys(suppliers).forEach((id) => literals.add(id));
  const portSupplier = facts.get('portSupplier');
  if (portSupplier && typeof portSupplier === 'object') {
    Object.keys(portSupplier).forEach((id) => literals.add(id));
    Object.values(portSupplier).forEach((id) => literals.add(id));
  }
  const plugs = facts.get('plugs');
  if (plugs && typeof plugs === 'object') {
    for (const list of Object.values(plugs)) {
      if (Array.isArray(list)) list.forEach((id) => literals.add(id));
    }
  }
  return literals;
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

function collectActiveNodes(activeStatements, nodeTable) {
  const active = new Set();
  for (const statement of activeStatements) {
    if (statement.kind === 'node') {
      active.add(statement.name);
      statement.children.forEach((child) => active.add(child));
    }
    if (statement.child) active.add(statement.child);
    if (statement.parent) active.add(statement.parent);
    if (statement.node) active.add(statement.node);
  }
  return [...active].filter((name) => nodeTable.has(name)).sort();
}

function findRoots(nodeTable) {
  const hasParent = new Set();
  for (const node of nodeTable.values()) {
    node.children.forEach((child) => hasParent.add(child));
  }
  return [...nodeTable.keys()].filter((name) => !hasParent.has(name));
}
