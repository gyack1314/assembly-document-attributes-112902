// 用料语言（BOML）的错误类型。所有诊断都带来源位置，便于维护人员定位。

export class BomlError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'BomlError';
    this.source = options.source ?? null;
    this.location = options.location ?? null;
    this.detail = options.detail ?? null;
    if (this.location) {
      this.message = `${this.source ?? 'program.bom'}:${this.location.line}:${this.location.column} ${message}`;
    } else if (this.source) {
      this.message = `${this.source}: ${message}`;
    }
  }
}

export class CompileError extends BomlError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'CompileError';
  }
}

// 运行期求解失败。code 区分：contradiction / unresolved / oscillating。
// 循环必须显式报告，不能用任何默认值把环断开。
export class RuntimeError extends BomlError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'RuntimeError';
    this.code = options.code ?? 'runtime';
    this.cycle = options.cycle ?? null;
    this.missing = options.missing ?? null;
  }
}
