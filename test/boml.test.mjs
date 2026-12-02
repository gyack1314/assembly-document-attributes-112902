import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/boml/parser.mjs';
import { CompileError, RuntimeError } from '../src/boml/errors.mjs';
import { compileProgram } from '../src/boml/compiler.mjs';
import { runVariant } from '../src/boml/solver.mjs';
import { FactStore } from '../src/boml/facts.mjs';
import {
  baseFacts,
  ambiguousProgram,
  ambiguousFacts,
  gatedCycleProgram,
  aggregationProgram,
  unknownSourceProgram,
  unknownSourceFacts,
} from './fixtures/programs.mjs';

const bomPath = fileURLToPath(new URL('../inputs/program.bom', import.meta.url));
const factsPath = fileURLToPath(new URL('../inputs/variants.json', import.meta.url));

async function compileBuiltin() {
  const [source, factsText] = await Promise.all([
    readFile(bomPath, 'utf8'),
    readFile(factsPath, 'utf8'),
  ]);
  const facts = JSON.parse(factsText);
  return compileProgram(source, { sourceName: 'program.bom', facts });
}

test('词法与语法：解析内置 program.bom 并生成 AST 节点', () => {
  const ast = parse(`
variant city
node base depends carrier and plug
derive base.port = carrier.port
choose plug matching base.port
`, 'sample.bom');
  assert.equal(ast.kind, 'program');
  const kinds = ast.statements.map((statement) => statement.kind);
  assert.deepEqual(kinds, ['variant', 'node', 'derive', 'choose']);
  const node = ast.statements[1];
  assert.deepEqual(node.children, ['carrier', 'plug']);
});

test('语法错误附带文件名与行列位置', () => {
  assert.throws(
    () => parse('derive base.port =', 'bad.bom'),
    (error) => error instanceof CompileError && /bad\.bom:1:/.test(error.message),
  );
});

test('编译：结构环与重复单元都会被拒绝，被引用部件自动登记为叶子', async () => {
  // 被 depends 引用但无 node 声明的部件自动成为叶子
  const leaf = await compileProgram('variant v\nnode a depends b\n', { facts: {} });
  assert.ok(leaf.nodeTable.has('b'));
  assert.deepEqual(leaf.nodeTable.get('b').children, []);

  const cyclic = 'variant v\nnode a depends b\nnode b depends a\n';
  await assert.rejects(() => compileProgram(cyclic, { facts: {} }), /结构环/);
});

test('编译：同一变体下重复定义单元被拒绝', async () => {
  const duplicate = `
variant v
node a depends b
derive a.x = b.y
derive a.x = b.z
`;
  await assert.rejects(() => compileProgram(duplicate, { facts: {} }), /重复定义/);
});

test('编译：when 门控按变体裁剪语句，依赖在不走的路径上不阻断', async () => {
  const compiled = await compileProgram(gatedCycleProgram, { sourceName: 'gated.bom', facts: baseFacts });
  const city = compiled.perVariant.get('city');
  const fleet = compiled.perVariant.get('fleet');
  // 每个变体各激活两条门控语句，且两个变体激活的语句集合互斥
  const cityGated = city.activeStatements.filter((s) => s.when);
  const fleetGated = fleet.activeStatements.filter((s) => s.when);
  assert.equal(cityGated.length, 2);
  assert.equal(fleetGated.length, 2);
  const cityTargets = new Set(cityGated.map((s) => `${s.node}.${s.attr}`));
  const fleetTargets = new Set(fleetGated.map((s) => `${s.node}.${s.attr}`));
  assert.deepEqual([...cityTargets].sort(), ['base.port', 'base.supply']);
  assert.deepEqual([...fleetTargets].sort(), ['base.port', 'base.supply']);
  // 同一目标单元在两个变体下由不同语句定义
  const cityPort = cityGated.find((s) => s.attr === 'port');
  const fleetPort = fleetGated.find((s) => s.attr === 'port');
  assert.notEqual(cityPort.location.line, fleetPort.location.line);
});

test('运行：city 变体存在唯一固定点', async () => {
  const compiled = await compileBuiltin();
  const result = runVariant(compiled, 'city', { facts: new FactStore(baseFacts) });
  assert.equal(result.status, 'unique');
  assert.equal(result.assignments.get('base.supply'), 'Atlas');
  assert.equal(result.assignments.get('base.port'), 'thin');
  assert.equal(result.assignments.get('plug.selection'), 'T1');
});

test('运行：fleet 变体给出多个有业务差异的解释，不擅自选默认供应商', async () => {
  const compiled = await compileBuiltin();
  const result = runVariant(compiled, 'fleet', { facts: new FactStore(baseFacts) });
  assert.equal(result.status, 'multiple');
  assert.ok(result.options.length >= 2);
  const suppliers = result.options.map((option) => option.assignment.get('base.supply')).sort();
  assert.deepEqual(suppliers, ['Atlas', 'Beacon']);
  // 业务差异必须明确列出需要负责人选择的单元
  assert.ok(result.options[0].differences.some((d) => d.cell === 'base.supply'));
});

test('运行：负责人固定一个方案后得到唯一解', async () => {
  const compiled = await compileBuiltin();
  const result = runVariant(compiled, 'fleet', {
    facts: new FactStore(baseFacts),
    pins: { 'base.port': 'wide', 'carrier.port': 'wide' },
  });
  assert.equal(result.status, 'unique');
  assert.equal(result.assignments.get('base.supply'), 'Beacon');
  assert.equal(result.assignments.get('plug.selection'), 'W1');
});

test('运行：振荡目录下 fleet 报环，环上单元路径可解释', async () => {
  const source = await readFile(bomPath, 'utf8');
  const oscillatingFacts = { ...baseFacts, portSupplier: baseFacts.oscillating };
  const compiled = await compileProgram(source, { sourceName: 'program.bom', facts: oscillatingFacts });
  const result = runVariant(compiled, 'fleet', { facts: new FactStore(oscillatingFacts) });
  assert.equal(result.status, 'oscillating');
  assert.ok(result.cycles.length >= 1);
  const cycleCells = result.cycles.flat();
  assert.ok(cycleCells.includes('base.supply'));
  assert.ok(cycleCells.includes('carrier.port'));
});

test('运行：另一个变体的环不阻止本变体生成有效订单', async () => {
  const oscillatingFacts = { ...baseFacts, portSupplier: baseFacts.oscillating };
  const compiled = await compileProgram(
    await readFile(bomPath, 'utf8'),
    { sourceName: 'program.bom', facts: oscillatingFacts },
  );
  const city = runVariant(compiled, 'city', { facts: new FactStore(oscillatingFacts) });
  assert.equal(city.status, 'unique');
  assert.equal(city.assignments.get('plug.selection'), 'T1');
});

test('运行：未知材料来源记为 unresolved，绝不用默认供应商断环', async () => {
  const compiled = await compileProgram(unknownSourceProgram, {
    sourceName: 'unknown.bom',
    facts: unknownSourceFacts,
  });
  const result = runVariant(compiled, 'std', { facts: new FactStore(unknownSourceFacts) });
  assert.equal(result.status, 'unresolved');
  assert.ok(result.missingFacts.length > 0);
  assert.equal(result.assignments, null);
});

test('运行：when 门控变体中 fleet 振荡而 city 仍唯一', async () => {
  const oscillatingFacts = { ...baseFacts, portSupplier: baseFacts.oscillating };
  const compiled = await compileProgram(gatedCycleProgram, {
    sourceName: 'gated.bom',
    facts: oscillatingFacts,
  });
  const fleet = runVariant(compiled, 'fleet', { facts: new FactStore(oscillatingFacts) });
  const city = runVariant(compiled, 'city', { facts: new FactStore(oscillatingFacts) });
  assert.equal(fleet.status, 'oscillating');
  assert.equal(city.status, 'unique');
  assert.equal(city.assignments.get('base.supply'), 'Atlas');
});

test('聚合：数值沿子部件向上汇总，且按变体取不同分支', async () => {
  const compiled = await compileProgram(aggregationProgram, {
    sourceName: 'aggregation.bom',
    facts: baseFacts,
  });
  const city = runVariant(compiled, 'city', { facts: new FactStore(baseFacts) });
  assert.equal(city.status, 'unique');
  assert.equal(city.numericValues.get('meter.load'), 1);
  assert.equal(city.numericValues.get('meter.total'), 5);
  const fleet = runVariant(compiled, 'fleet', { facts: new FactStore(baseFacts) });
  assert.equal(fleet.numericValues.get('meter.load'), 3);
  assert.equal(fleet.numericValues.get('meter.total'), 7);
});

test('矛盾：固定值不在可行集合内时抛出矛盾错误', async () => {
  const compiled = await compileBuiltin();
  assert.throws(
    () => runVariant(compiled, 'city', {
      facts: new FactStore(baseFacts),
      pins: { 'base.port': 'nope' },
    }),
    (error) => error instanceof RuntimeError && error.code === 'contradiction',
  );
});

test('双可行程序：枚举到多个解释且差异仅在业务单元', async () => {
  const compiled = await compileProgram(ambiguousProgram, {
    sourceName: 'ambiguous.bom',
    facts: ambiguousFacts,
  });
  const result = runVariant(compiled, 'std', { facts: new FactStore(ambiguousFacts) });
  assert.equal(result.status, 'multiple');
  const diffCells = result.options[0].differences.map((d) => d.cell);
  assert.ok(diffCells.includes('part.supply') || diffCells.includes('root.supply'));
});

test('派生：union 汇总字符串字面量并在树中回传，不参与有限域枚举', async () => {
  const program = `
variant std
node root depends a and b
derive a.tag = "x"
derive b.tag = "y"
derive root.tags = union(a.tag, b.tag)
`;
  const compiled = await compileProgram(program, { sourceName: 'union.bom', facts: baseFacts });
  const result = runVariant(compiled, 'std', { facts: new FactStore(baseFacts) });
  assert.equal(result.status, 'unique');
  assert.equal(result.numericValues.get('root.tags'), 'x;y');
  const root = result.tree.find((node) => node.node === 'root');
  assert.equal(root.facts.tags, 'x;y');
});
