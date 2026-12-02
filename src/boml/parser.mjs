// BOML 递归下降语法分析器，输出 AST。
//
// 语句：
//   import "path" [as name] [when variant=... ]
//   variant name
//   node name depends child [and child ...] [when ...]
//   inherit child.attr = parent.attr [when ...]
//   derive node.attr = expr [when ...]
//   choose node matching expr [when ...]
// 表达式优先级：if 表达式 < 比较 < 加减 < 乘除 < 一元 < 初等（成员/调用/括号/字面量）
import { tokenize } from './lexer.mjs';
import { CompileError } from './errors.mjs';

const KEYWORDS = new Set([
  'import', 'as', 'when', 'variant', 'node', 'depends', 'and',
  'inherit', 'derive', 'choose', 'matching', 'if', 'then', 'else',
]);

export function parse(source, sourceName = 'program.bom') {
  const tokens = tokenize(source, sourceName);
  const parser = new Parser(tokens, sourceName);
  return parser.parseProgram();
}

class Parser {
  constructor(tokens, sourceName) {
    this.tokens = tokens;
    this.pos = 0;
    this.sourceName = sourceName;
  }

  get current() {
    return this.tokens[this.pos];
  }

  peek(offset = 0) {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  advance() {
    const token = this.current;
    this.pos += 1;
    return token;
  }

  expect(type) {
    const token = this.current;
    if (token.type !== type) {
      throw new CompileError(
        `期望 ${type}，实际得到 ${token.type === 'eof' ? '语句结束' : JSON.stringify(token.value)}`,
        { source: this.sourceName, location: token.location },
      );
    }
    return this.advance();
  }

  expectKeyword(word) {
    const token = this.current;
    if (token.type !== 'ident' || token.value !== word) {
      throw new CompileError(
        `期望关键字 ${word}，实际得到 ${token.type === 'eof' ? '语句结束' : JSON.stringify(token.value)}`,
        { source: this.sourceName, location: token.location },
      );
    }
    return this.advance();
  }

  isKeyword(word) {
    return this.current.type === 'ident' && this.current.value === word;
  }

  isPunctuation(type) {
    return this.current.type === type;
  }

  skipSeparators() {
    while (this.current.type === 'newline') this.advance();
  }

  parseProgram() {
    const statements = [];
    this.skipSeparators();
    while (this.current.type !== 'eof') {
      statements.push(this.parseStatement());
      // 语句结束：换行、分号或文件尾
      if (this.current.type === 'newline') {
        this.skipSeparators();
      } else if (this.current.type !== 'eof') {
        throw new CompileError(
          `语句后缺少换行，意外的 token ${JSON.stringify(this.current.value)}`,
          { source: this.sourceName, location: this.current.location },
        );
      }
    }
    return { kind: 'program', source: this.sourceName, statements };
  }

  parseStatement() {
    const token = this.current;
    if (token.type !== 'ident') {
      throw new CompileError('语句必须以关键字开头', {
        source: this.sourceName,
        location: token.location,
      });
    }
    switch (token.value) {
      case 'import':
        return this.parseImport();
      case 'variant':
        return this.parseVariant();
      case 'node':
        return this.parseNode();
      case 'inherit':
        return this.parseInherit();
      case 'derive':
        return this.parseDerive();
      case 'choose':
        return this.parseChoose();
      default:
        throw new CompileError(`未知语句关键字 ${JSON.stringify(token.value)}`, {
          source: this.sourceName,
          location: token.location,
        });
    }
  }

  parseWhenClause() {
    // when 子句只允许 variant 与值的比较，编译期即可判定某变体下该语句是否生效
    if (!this.isKeyword('when')) return null;
    const location = this.advance().location;
    const left = this.parseRef();
    this.expect('=');
    const right = this.parseAtom();
    return { kind: 'when', left, right, location };
  }

  parseImport() {
    const location = this.expectKeyword('import').location;
    const path = this.expect('string').value;
    let alias = null;
    if (this.isKeyword('as')) {
      this.advance();
      alias = this.expect('ident').value;
    }
    const when = this.parseWhenClause();
    return { kind: 'import', path, alias, when, location };
  }

  parseVariant() {
    const location = this.expectKeyword('variant').location;
    const name = this.expect('ident').value;
    const when = this.parseWhenClause();
    return { kind: 'variant', name, when, location };
  }

  parseNode() {
    const location = this.expectKeyword('node').location;
    const name = this.parseNodeName();
    this.expectKeyword('depends');
    const children = [this.parseNodeName()];
    while (this.isKeyword('and')) {
      this.advance();
      children.push(this.parseNodeName());
    }
    const when = this.parseWhenClause();
    return { kind: 'node', name, children, when, location };
  }

  parseInherit() {
    const location = this.expectKeyword('inherit').location;
    const child = this.parseNodeName();
    this.expect('.');
    const childAttr = this.expect('ident').value;
    this.expect('=');
    const parent = this.parseNodeName();
    this.expect('.');
    const parentAttr = this.expect('ident').value;
    const when = this.parseWhenClause();
    return {
      kind: 'inherit',
      child,
      childAttr,
      parent,
      parentAttr,
      when,
      location,
    };
  }

  parseDerive() {
    const location = this.expectKeyword('derive').location;
    const node = this.parseNodeName();
    this.expect('.');
    const attr = this.expect('ident').value;
    this.expect('=');
    const expr = this.parseExpression();
    const when = this.parseWhenClause();
    return { kind: 'derive', node, attr, expr, when, location };
  }

  parseChoose() {
    const location = this.expectKeyword('choose').location;
    const node = this.parseNodeName();
    this.expectKeyword('matching');
    const expr = this.parseExpression();
    const when = this.parseWhenClause();
    return { kind: 'choose', node, expr, when, location };
  }

  parseNodeName() {
    const token = this.expect('ident');
    if (KEYWORDS.has(token.value)) {
      throw new CompileError(`${JSON.stringify(token.value)} 是保留关键字，不能作为部件名`, {
        source: this.sourceName,
        location: token.location,
      });
    }
    return token.value;
  }

  // ---- 表达式 ----

  parseExpression() {
    if (this.isKeyword('if')) return this.parseIfExpression();
    return this.parseComparison();
  }

  parseIfExpression() {
    const location = this.expectKeyword('if').location;
    const condition = this.parseComparison();
    this.expectKeyword('then');
    const consequent = this.parseExpression();
    this.expectKeyword('else');
    const alternate = this.parseExpression();
    return { kind: 'if', condition, consequent, alternate, location };
  }

  parseComparison() {
    let left = this.parseAdditive();
    while (this.isPunctuation('=')) {
      const location = this.advance().location;
      const right = this.parseAdditive();
      left = { kind: 'compare', op: '=', left, right, location };
    }
    return left;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while (this.isPunctuation('+') || this.isPunctuation('-')) {
      const operator = this.advance();
      const right = this.parseMultiplicative();
      left = { kind: 'binary', op: operator.value, left, right, location: operator.location };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    while (this.isPunctuation('*') || this.isPunctuation('/')) {
      const operator = this.advance();
      const right = this.parseUnary();
      left = { kind: 'binary', op: operator.value, left, right, location: operator.location };
    }
    return left;
  }

  parseUnary() {
    if (this.isPunctuation('-')) {
      const location = this.advance().location;
      return { kind: 'unary', op: '-', argument: this.parseUnary(), location };
    }
    if (this.isPunctuation('+')) {
      this.advance();
      return this.parseUnary();
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let expr = this.parseAtom();
    for (;;) {
      if (this.isPunctuation('.')) {
        const location = this.advance().location;
        const member = this.expect('ident').value;
        expr = { kind: 'member', object: expr, member, location };
      } else if (this.isPunctuation('(')) {
        const location = this.advance().location;
        const args = [];
        if (!this.isPunctuation(')')) {
          args.push(this.parseExpression());
          while (this.isPunctuation(',')) {
            this.advance();
            args.push(this.parseExpression());
          }
        }
        this.expect(')');
        if (expr.kind !== 'ref') {
          throw new CompileError('只有具名函数可以调用', {
            source: this.sourceName,
            location,
          });
        }
        expr = { kind: 'call', callee: expr.name, args, location };
      } else {
        break;
      }
    }
    return expr;
  }

  parseAtom() {
    const token = this.current;
    if (token.type === 'number') {
      this.advance();
      return { kind: 'literal', value: token.value, valueKind: 'number', location: token.location };
    }
    if (token.type === 'string') {
      this.advance();
      return { kind: 'literal', value: token.value, valueKind: 'string', location: token.location };
    }
    if (token.type === '(') {
      this.advance();
      const expr = this.parseExpression();
      this.expect(')');
      return expr;
    }
    if (token.type === 'ident') {
      this.advance();
      return { kind: 'ref', name: token.value, location: token.location };
    }
    throw new CompileError(
      `无法解析的表达式 token ${token.type === 'eof' ? '语句结束' : JSON.stringify(token.value)}`,
      { source: this.sourceName, location: token.location },
    );
  }

  // when 子句中的左值引用
  parseRef() {
    const start = this.parseAtom();
    let expr = start;
    while (this.isPunctuation('.')) {
      const location = this.advance().location;
      const member = this.expect('ident').value;
      expr = { kind: 'member', object: expr, member, location };
    }
    return expr;
  }
}
