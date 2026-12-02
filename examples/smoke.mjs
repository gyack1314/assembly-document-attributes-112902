import { readFile } from 'node:fs/promises';
import { compileProgram } from '../src/boml/compiler.mjs';
import { runVariant } from '../src/boml/solver.mjs';

const source = await readFile(new URL('../inputs/program.bom', import.meta.url), 'utf8');
const facts = JSON.parse(await readFile(new URL('../inputs/variants.json', import.meta.url), 'utf8'));

const compiled = await compileProgram(source, { sourceName: 'program.bom', facts });
for (const variant of compiled.variants) {
  const result = runVariant(compiled, variant, { facts });
  console.log('---', variant, result.status);
  if (result.status === 'multiple') {
    for (const option of result.options) {
      console.log(option.id, JSON.stringify([...option.assignment.entries()]));
    }
    console.log('differences', JSON.stringify(result.options[0].differences));
  } else if (result.status === 'unique') {
    console.log(JSON.stringify([...result.assignments.entries()]));
  } else {
    console.log(result.error, result.cycles, result.missingFacts);
  }
}

// 振荡对照：把 portSupplier 换成 oscillating 目录后再跑 fleet
const oscillatingFacts = { ...facts, portSupplier: facts.oscillating };
const compiled2 = await compileProgram(source, { sourceName: 'program.bom', facts: oscillatingFacts });
const fleetOsc = runVariant(compiled2, 'fleet', { facts: oscillatingFacts });
const cityOsc = runVariant(compiled2, 'city', { facts: oscillatingFacts });
console.log('--- oscillating fleet:', fleetOsc.status, fleetOsc.error);
console.log('--- oscillating city:', cityOsc.status,
  cityOsc.assignments ? JSON.stringify([...cityOsc.assignments.entries()]) : cityOsc.error);
