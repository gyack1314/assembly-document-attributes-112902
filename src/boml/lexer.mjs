// BOML 词法分析器。
// 关键字（variant/node/...）在语法层区分，词法只产出标识符与符号。
import { CompileError } from './errors.mjs';

const SINGLE_CHARS = new Set([
  '(', ')', '.', ',', '=', '+', '-', '*', '/', '[', ']', ':',
]);

export function tokenize(source, sourceName = 'program.bom') {
  const tokens = [];
  const text = source;
  let i = 0;
  let line = 1;
  let column = 1;

  const location = () => ({ line, column });

  const advance = () => {
    const ch = text[i++];
    if (ch === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return ch;
  };

  while (i < text.length) {
    const ch = text[i];

    // 空白与换行（换行作为语句分隔符之一）
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      advance();
      continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'newline', value: '\n', location: location() });
      advance();
      continue;
    }

    // 注释：// 行注释 与 # 行注释
    if (ch === '#' || (ch === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') advance();
      continue;
    }

    // 字符串字面量
    if (ch === '"' || ch === "'") {
      const start = location();
      const quote = advance();
      let value = '';
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\n') {
          throw new CompileError('字符串字面量不能跨行', { source: sourceName, location: start });
        }
        if (text[i] === '\\') {
          advance();
          if (i >= text.length) {
            throw new CompileError('字符串转义未结束', { source: sourceName, location: start });
          }
          const escaped = advance();
          value += escaped === 'n' ? '\n'
            : escaped === 't' ? '\t'
              : escaped === '\\' ? '\\'
                : escaped === quote ? quote
                  : escaped;
        } else {
          value += advance();
        }
      }
      if (i >= text.length) {
        throw new CompileError('字符串字面量缺少结束引号', { source: sourceName, location: start });
      }
      advance(); // 结束引号
      tokens.push({ type: 'string', value, location: start });
      continue;
    }

    // 数字字面量（含小数）
    if (isDigit(ch)) {
      const start = location();
      let value = '';
      while (i < text.length && isDigit(text[i])) value += advance();
      if (text[i] === '.' && isDigit(text[i + 1])) {
        value += advance();
        while (i < text.length && isDigit(text[i])) value += advance();
      }
      tokens.push({ type: 'number', value: Number(value), location: start });
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const start = location();
      let value = '';
      while (i < text.length && isIdentPart(text[i])) value += advance();
      tokens.push({ type: 'ident', value, location: start });
      continue;
    }

    // 单字符符号
    if (SINGLE_CHARS.has(ch)) {
      const start = location();
      advance();
      tokens.push({ type: ch, value: ch, location: start });
      continue;
    }

    throw new CompileError(`无法识别的字符 ${JSON.stringify(ch)}`, {
      source: sourceName,
      location: location(),
    });
  }

  tokens.push({ type: 'eof', value: '', location: location() });
  return tokens.filter((token) => token.type !== 'comment');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch) || ch === '-';
}
