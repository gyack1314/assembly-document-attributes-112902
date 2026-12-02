// 事实层：外部资料（供应商目录、端口目录、替代件清单等）的只读视图。
// 每个事实有稳定的点分路径与规范哈希，供订单复验与变更扩散查询使用。
import { createHash } from 'node:crypto';

export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalize(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys
    .map((key) => JSON.stringify(key) + ':' + canonicalize(value[key]))
    .join(',') + '}';
}

export function hashValue(value) {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class FactStore {
  constructor(data = {}, options = {}) {
    if (!isObject(data)) {
      throw new TypeError('FactStore 只接受普通对象作为事实根');
    }
    this.data = data;
    this.displayNames = new Map(options.displayNames ?? []);
    this.missingAccesses = new Set();
    this.accessedPaths = new Set();
  }

  // 复制视图但共享数据；显示名与缺失记录独立，便于一次运行隔离统计。
  view() {
    const view = new FactStore(this.data);
    view.displayNames = new Map(this.displayNames);
    return view;
  }

  rename(canonicalId, displayName) {
    this.displayNames.set(canonicalId, displayName);
  }

  getDisplayName(canonicalId) {
    return this.displayNames.get(canonicalId) ?? canonicalId;
  }

  has(path) {
    return this.#locate(path).found;
  }

  get(path) {
    const located = this.#locate(path);
    if (!located.found) {
      this.missingAccesses.add(path);
      return undefined;
    }
    this.accessedPaths.add(path);
    return located.value;
  }

  hash(path) {
    const located = this.#locate(path);
    if (!located.found) return null;
    return hashValue(located.value);
  }

  // 枚举所有叶子事实路径（数组按索引展开）
  leafPaths(prefix = '') {
    const root = prefix ? this.#locate(prefix).value : this.data;
    const paths = [];
    this.#collect(root, prefix, paths);
    return paths;
  }

  #collect(value, path, paths) {
    if (isObject(value)) {
      for (const key of Object.keys(value).sort()) {
        this.#collect(value[key], path ? `${path}.${key}` : key, paths);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => {
        this.#collect(item, `${path}.${index}`, paths);
      });
    } else {
      paths.push(path);
    }
  }

  #locate(path) {
    const parts = path.split('.').filter((part) => part.length > 0);
    let current = this.data;
    for (const part of parts) {
      if (current === null || typeof current !== 'object' || !(part in current)) {
        return { found: false, value: undefined };
      }
      current = current[part];
    }
    return { found: true, value: current };
  }
}

export function classifySymbol(name, kinds) {
  if (kinds.supplier.has(name)) return 'supplier';
  if (kinds.port.has(name)) return 'port';
  if (kinds.plug.has(name)) return 'plug';
  return 'unknown';
}
