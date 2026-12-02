import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileProgram } from '../src/boml/compiler.mjs';
import { runVariant } from '../src/boml/solver.mjs';
import { FactStore } from '../src/boml/facts.mjs';
import { CompileError } from '../src/boml/errors.mjs';

const facts = {
  suppliers: { Atlas: { port: 'thin' } },
  portSupplier: { thin: 'Atlas' },
  plugs: { thin: ['T1'] },
};

const mainSource = `
variant city
import "./parts.bom"
node base depends carrier
inherit carrier.supply = base.supply
derive base.port = carrier.port
derive base.supply = Atlas
choose plug matching base.port
`;

const partsSource = `
node carrier depends plug
derive carrier.port = spec(carrier.supply).port
`;

function memoryLoader(files) {
  return async (path) => {
    if (path in files) return files[path];
    throw new Error(`ENOENT: ${path}`);
  };
}

test('导入：跨文件部件定义被展开，编译与求解一致', async () => {
  const loader = memoryLoader({
    '/work/main.bom': mainSource,
    '/work/parts.bom': partsSource,
  });
  const compiled = await compileProgram(mainSource, {
    sourceName: '/work/main.bom',
    facts,
    loader,
  });
  assert.ok(compiled.nodeTable.has('carrier'));
  assert.ok(compiled.nodeTable.has('plug'));
  const result = runVariant(compiled, 'city', { facts: new FactStore(facts) });
  assert.equal(result.status, 'unique');
  assert.equal(result.assignments.get('carrier.port'), 'thin');
});

test('导入：同一文件重复导入只展开一次', async () => {
  const source = `
variant city
import "./parts.bom"
import "./parts.bom"
node base depends carrier
inherit carrier.supply = base.supply
derive base.port = carrier.port
derive base.supply = Atlas
choose plug matching base.port
`;
  const loader = memoryLoader({ '/work/m.bom': source, '/work/parts.bom': partsSource });
  const compiled = await compileProgram(source, { sourceName: '/work/m.bom', facts, loader });
  const carrierPortRules = compiled.statements.filter(
    (statement) => statement.kind === 'derive' && statement.node === 'carrier',
  );
  assert.equal(carrierPortRules.length, 1);
});

test('导入：缺失文件报错并指出 import 位置', async () => {
  const loader = memoryLoader({ '/work/m.bom': mainSource });
  await assert.rejects(
    () => compileProgram(mainSource, { sourceName: '/work/m.bom', facts, loader }),
    (error) => error instanceof CompileError && /parts\.bom/.test(error.message),
  );
});

test('导入：when 门控导入在不匹配变体下整体不激活', async () => {
  const source = `
variant city
variant fleet
import "./fleet-only.bom" when variant=fleet
node base depends plug
derive base.supply = Atlas
choose plug matching base.port
derive base.port = thin
`;
  const fleetOnly = `
node rig depends plug
derive rig.note = fleet-only
`;
  const loader = memoryLoader({ '/work/m.bom': source, '/work/fleet-only.bom': fleetOnly });
  const compiled = await compileProgram(source, { sourceName: '/work/m.bom', facts, loader });
  assert.ok(compiled.perVariant.get('fleet').activeNodes.includes('rig'));
  assert.ok(!compiled.perVariant.get('city').activeNodes.includes('rig'));
});
