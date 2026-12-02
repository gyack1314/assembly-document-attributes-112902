#!/usr/bin/env node
// 命令行入口：compile / run / replay / impact
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { compile, run, runAll, FactStore, OrderLedger, impactQuery } from './index.mjs';
import { BomlError } from './boml/errors.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const [key, value] = arg.slice(2).split('=');
      flags[key] = value ?? true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function print(value) {
  process.stdout.write(JSON.stringify(value, jsonReplacer, 2) + '\n');
}

function jsonReplacer(key, value) {
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Set) return [...value];
  return value;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const bomPath = flags.bom ?? 'inputs/program.bom';
  const factsPath = flags.facts ?? 'inputs/variants.json';

  if (!command || command === 'help' || flags.help) {
    process.stdout.write([
      '用法：node src/cli.mjs <命令> [--bom=路径] [--facts=路径]',
      '命令：',
      '  compile   编译用料程序，输出按变体裁剪后的结构',
      '  run       求解变体（--variant=名称，缺省求全部变体）',
      '  replay    重放 facts 中的 events，输出每个事件结果与订单复验',
      '  impact    变更扩散查询：当前事实下所有已签发订单的复验结论',
      '',
    ].join('\n'));
    return;
  }

  const source = await readFile(bomPath, 'utf8');
  const rawFacts = await readJson(factsPath);

  if (command === 'compile') {
    const compiled = await compile(source, { sourceName: basename(bomPath), facts: rawFacts });
    print(compileSummary(compiled));
    return;
  }

  const compiled = await compile(source, { sourceName: basename(bomPath), facts: rawFacts });
  const facts = new FactStore(rawFacts);

  if (command === 'run') {
    if (flags.variant) {
      print(run(compiled, String(flags.variant), { facts }));
    } else {
      print(runAll(compiled, { facts }));
    }
    return;
  }

  if (command === 'replay') {
    const ledger = new OrderLedger(rawFacts);
    const context = { compiled };
    const trace = [];
    for (const event of rawFacts.events ?? []) {
      trace.push(ledger.applyEvent(event, context));
    }
    print({
      events: trace,
      issued: [...ledger.issued.keys()],
      validations: [...ledger.issued.keys()].map((orderId) =>
        ledger.validate(orderId, context)),
    });
    return;
  }

  if (command === 'impact') {
    const ledger = new OrderLedger(rawFacts);
    const context = { compiled };
    for (const event of rawFacts.events ?? []) {
      const [kind] = event;
      if (kind === 'validate') continue;
      ledger.applyEvent(event, context);
    }
    print(impactQuery(ledger, context));
    return;
  }

  throw new Error(`未知命令 ${command}`);
}

function compileSummary(compiled) {
  return {
    sourceName: compiled.sourceName,
    variants: compiled.variants,
    rootNodes: compiled.rootNodes,
    nodeOrder: compiled.nodeOrder,
    perVariant: Object.fromEntries([...compiled.perVariant.entries()].map(([name, config]) => [
      name,
      {
        activeNodes: config.activeNodes,
        externalRefs: config.externalRefs,
        inactiveExternalRefs: config.inactiveExternalRefs,
        missingFacts: config.missingFacts,
        inactiveStatements: config.inactiveStatements.length,
      },
    ])),
  };
}

main().catch((error) => {
  if (error instanceof BomlError) {
    process.stderr.write(error.message + '\n');
  } else {
    process.stderr.write((error.stack ?? error.message) + '\n');
  }
  process.exitCode = 1;
});
