import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compileProgram } from '../src/boml/compiler.mjs';
import { FactStore } from '../src/boml/facts.mjs';
import { OrderLedger, validateOrder, impactQuery } from '../src/orders/replay.mjs';
import { baseFacts } from './fixtures/programs.mjs';

const bomPath = fileURLToPath(new URL('../inputs/program.bom', import.meta.url));

async function compileWith(facts) {
  const source = await readFile(bomPath, 'utf8');
  return compileProgram(source, { sourceName: 'program.bom', facts });
}

function replayAll(facts, { skipValidate = false } = {}) {
  const ledger = new OrderLedger(facts);
  const trace = [];
  return (async () => {
    const compiled = await compileWith(facts);
    const context = { compiled };
    for (const event of facts.events) {
      if (skipValidate && event[0] === 'validate') continue;
      trace.push(ledger.applyEvent(event, context));
    }
    return { ledger, trace, context, compiled };
  })();
}

test('订单：preview 多解 → choose 拍板 → issue 生成带哈希的签发依据', async () => {
  const { trace, ledger } = await replayAll(baseFacts);
  assert.equal(trace[0].status, 'multiple');
  assert.equal(trace[1].status, 'unique');
  assert.equal(trace[1].chosenValue, 'wide');
  const order = ledger.issued.get('O1');
  assert.ok(order);
  assert.equal(order.status, 'issued');
  assert.ok(order.basis.basisHash.length === 64);
  assert.deepEqual(order.basis.pinnedCells.sort(), ['base.port', 'carrier.port']);
  assert.equal(order.selection['base.supply'], 'Beacon');
});

test('复验：仅显示名变化时 unchanged，可照原依据继续', async () => {
  const facts = JSON.parse(JSON.stringify(baseFacts));
  // 去掉 revisePort，只保留 rename
  facts.events = facts.events.filter((event) => event[0] !== 'revisePort');
  const { ledger, context } = await replayAll(facts);
  const report = validateOrder(ledger.issued.get('O1'), context.compiled, ledger.currentFacts, ledger.renameLog);
  assert.equal(report.classification, 'unchanged');
  assert.equal(report.canContinueOnOriginalBasis, true);
  assert.deepEqual(report.factChanges, []);
  assert.ok(report.renamed.includes('Beacon'));
});

test('复验：目录修订破坏配套时 incompatible，事实哈希与受影响单元都被列出', async () => {
  const { ledger, trace, context } = await replayAll(baseFacts);
  const validation = trace.find((event) => event.kind === 'validation');
  assert.equal(validation.classification, 'incompatible');
  assert.equal(validation.canContinueOnOriginalBasis, false);
  assert.ok(validation.factChanges.some((change) => change.fact === 'suppliers'));
  const cells = validation.affectedCells.map((change) => change.cell);
  assert.ok(cells.includes('base.supply'));
  assert.ok(cells.includes('plug.selection'));
  // 报告中的结论与直接复验一致
  const direct = ledger.validate('O1', context);
  assert.equal(direct.classification, 'incompatible');
});

test('复验：可互换但需重新同意判定为 interchangeable', async () => {
  // 构造一个不破坏可行性、只改变可替代项清单的修订：新增一个合格 plug
  const facts = JSON.parse(JSON.stringify(baseFacts));
  facts.events = [
    ['preview', 'fleet'],
    ['choose', 'fleet', 'wide'],
    ['issue', 'fleet', 'O1'],
  ];
  const { ledger, context } = await replayAll(facts);
  // 在新事实里给 wide 增加一个仍然合格的替代件，原选择依旧可行
  const newFacts = JSON.parse(JSON.stringify(facts));
  newFacts.plugs.wide = ['W1', 'W2'];
  const newStore = new FactStore(newFacts);
  const report = validateOrder(ledger.issued.get('O1'), context.compiled, newStore, ledger.renameLog);
  // 原端口/供应商仍可行，但替代件清单扩大导致选择不再唯一，需要重新同意
  assert.equal(report.replayedStatus, 'multiple');
  assert.equal(report.classification, 'interchangeable');
  assert.equal(report.canContinueOnOriginalBasis, false);
  assert.ok(report.factChanges.some((change) => change.fact === 'plugs'));
});

test('变更扩散：impact 查询列出每个已办事项的结论，未受影响订单可继续', async () => {
  const { ledger, context } = await replayAll(baseFacts, { skipValidate: true });
  const report = impactQuery(ledger, context);
  assert.equal(report.total, 1);
  assert.deepEqual(report.incompatible, ['O1']);
  assert.deepEqual(report.unchanged, []);
  assert.ok(report.orders[0].factChanges.length > 0);
});

test('变更扩散：共享单元的订单互为相邻订购件', async () => {
  const facts = JSON.parse(JSON.stringify(baseFacts));
  facts.events = [
    ['preview', 'fleet'],
    ['choose', 'fleet', 'wide'],
    ['issue', 'fleet', 'O1'],
    ['issue', 'fleet', 'O2'],
  ];
  const { ledger } = await replayAll(facts);
  const o1 = ledger.issued.get('O1');
  const o2 = ledger.issued.get('O2');
  assert.ok(o1.adjacentOrders.includes('O2'));
  assert.ok(o2.adjacentOrders.includes('O1'));
});

test('草稿可继续计算：未签发的新部件不影响已签发订单的复验', async () => {
  const facts = JSON.parse(JSON.stringify(baseFacts));
  facts.events = [
    ['preview', 'fleet'],
    ['choose', 'fleet', 'wide'],
    ['issue', 'fleet', 'O1'],
  ];
  const { ledger, context } = await replayAll(facts);
  // 新部件以草稿形式预览，但不签发
  const preview = ledger.applyEvent(['preview', 'city'], context);
  assert.ok(['unique', 'multiple'].includes(preview.status));
  const report = ledger.validate('O1', context);
  assert.equal(report.classification, 'unchanged');
});
