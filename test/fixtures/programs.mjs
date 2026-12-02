// 测试夹具：覆盖固定点、多解释、循环、未知来源、when 门控与聚合。
export const baseFacts = {
  suppliers: {
    Atlas: { port: 'thin', weight: 10 },
    Beacon: { port: 'wide', weight: 20 },
  },
  portSupplier: { thin: 'Atlas', wide: 'Beacon' },
  plugs: { thin: ['T1'], wide: ['W1'] },
  choices: [
    { variant: 'city' },
    { variant: 'fleet' },
  ],
  events: [
    ['preview', 'fleet'],
    ['choose', 'fleet', 'wide'],
    ['issue', 'fleet', 'O1'],
    ['rename', 'Beacon', 'BeaconGroup'],
    ['revisePort', 'Beacon', 'thin'],
    ['validate', 'O1'],
  ],
  archives: [
    { order: 'O0', variant: 'city', supplier: 'Atlas', plug: 'T1', port: 'thin' },
  ],
  oscillating: { thin: 'Beacon', wide: 'Atlas' },
};

// 双可行供应商：两个供应商都能满足端口，产生 multiple 解释。
export const ambiguousProgram = `
variant std
node root depends part
derive part.port = spec(part.supply).port
derive root.supply = part.supply
derive part.supply = if root.port=wide then Beacon else Atlas
derive root.port = part.port
choose part matching root.port
`;

export const ambiguousFacts = {
  suppliers: {
    Atlas: { port: 'thin' },
    Beacon: { port: 'wide' },
  },
  portSupplier: { thin: 'Atlas', wide: 'Beacon' },
  plugs: { thin: ['T1'], wide: ['W1'] },
};

// 仅 fleet 变体包含振荡环；city 变体走固定字面量，必须仍然可解。
export const gatedCycleProgram = `
variant city
variant fleet
node base depends carrier
inherit carrier.supply = base.supply
derive carrier.port = spec(carrier.supply).port
derive base.port = carrier.port when variant=fleet
derive base.supply = port.supplier when variant=fleet
derive base.port = thin when variant=city
derive base.supply = Atlas when variant=city
`;

// 纯聚合与 when 门控：数值沿子部件向上汇总，按变体取不同分支。
export const aggregationProgram = `
variant city
variant fleet
node meter depends probe
derive probe.weight = 4
derive meter.load = 3 when variant=fleet
derive meter.load = 1 when variant=city
derive meter.total = sum(probe.weight, meter.load)
`;

// 未知材料来源：引用的供应商目录不存在，绝不能用默认值断环。
export const unknownSourceProgram = `
variant std
node base depends carrier
inherit carrier.supply = base.supply
derive carrier.port = spec(carrier.supply).port
derive base.port = carrier.port
derive base.supply = port.supplier
`;

export const unknownSourceFacts = {
  suppliers: { Atlas: { port: 'thin' } },
  portSupplier: {},
  plugs: { thin: ['T1'] },
};
