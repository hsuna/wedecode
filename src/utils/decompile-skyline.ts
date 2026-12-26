/**
 * 本项目遵循 GPL-3.0 开源协议
 *
 * Skyline (glass-easel) 模板反编译
 *
 * Skyline 页面不生成 $gwx 模板函数, 而是通过 __wxCodeSpace__.batchAddCompiledTemplate 注册
 * 编译后的模板函数 (形如 H[""]=(R,C,D,U,A)=>{...; return {C:a,B:A}}).
 * 这里实现对模板函数的最小 JS 子集符号解释器: 以符号值代替页面 data，执行模板构建过程,
 * 还原出元素树 / 条件分支(wx:if) / 列表(wx:for) / 插槽(slot) / 属性与事件绑定, 最终输出 WXML。
 * */

import process from "node:process";
import esprima from "esprima";

/* ======================= 符号表达式 ======================= */

function isSym(v: any): boolean {
  return !!(v && typeof v === "object" && v.$sym === true);
}

function sym(kind: string, props: Record<string, any> = {}): any {
  return Object.assign({ $sym: true, kind }, props);
}
function symPath(name: string): any { return sym("path", { name }); }
function symLit(value: any): any { return sym("lit", { value }); }
function symUn(op: string, arg: any): any { return sym("un", { op, arg }); }
function symBin(op: string, left: any, right: any): any { return sym("bin", { op, left, right }); }
function symCond(test: any, cons: any, alt: any): any { return sym("cond", { test, cons, alt }); }
function symMember(obj: any, prop: any, computed: boolean): any { return sym("member", { obj, prop, computed }); }
function symCall(callee: any, args: any[]): any { return sym("call", { callee, args }); }
function symConcat(parts: any[]): any { return sym("concat", { parts }); }

function pQuote(s: any): string {
  return "'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n") + "'";
}

const EQ_OPS = ["==", "===", "!=", "!==", "<", ">", "<=", ">="];

function binPrec(op: string): number {
  if (op === "||" || op === "??") return 2;
  if (op === "&&") return 3;
  if (EQ_OPS.indexOf(op) >= 0) return 4;
  if (op === "+" || op === "-") return 5;
  if (op === "*" || op === "/" || op === "%") return 6;
  return 4;
}

function sPrec(node: any): number {
  if (!isSym(node)) return 9;
  switch (node.kind) {
    case "cond": return 1;
    case "bin": return binPrec(node.op);
    case "concat": return 5;
    case "un": return 7;
    default: return 8;
  }
}

function printAtom(v: any): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "string") return pQuote(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "function") return "function(){}";
  if (Array.isArray(v)) return "[" + v.map(x => isSym(x) ? sPrint(x, 0) : printAtom(x)).join(", ") + "]";
  if (typeof v === "object") return "{}";
  return String(v);
}

function sPrint(node: any, parentPrec = 0): string {
  if (!isSym(node)) return printAtom(node);
  let out = "";
  const p = sPrec(node);
  switch (node.kind) {
    case "path": out = node.name || "data"; break;
    case "lit": out = printAtom(node.value); break;
    case "un": {
      const arg = sPrint(node.arg, 7);
      out = node.op === "!" || node.op === "-" || node.op === "+" ? node.op + arg : node.op + " " + arg;
      break;
    }
    case "bin": {
      const lp = p;
      const rp = node.op === "&&" || node.op === "||" || node.op === "??" ? p : p + 1;
      out = sPrint(node.left, lp) + " " + node.op + " " + sPrint(node.right, rp);
      break;
    }
    case "concat": out = node.parts.map(x => sPrint(x, 5)).join(" + "); break;
    case "cond": out = sPrint(node.test, 1) + " ? " + sPrint(node.cons, 1) + " : " + sPrint(node.alt, 1); break;
    case "member": {
      const prop = node.computed ? (isSym(node.prop) ? sPrint(node.prop, 0) : printAtom(node.prop)) : node.prop;
      out = sPrint(node.obj, 8) + (node.computed ? "[" + prop + "]" : "." + prop);
      break;
    }
    case "call": out = sPrint(node.callee, 8) + "(" + node.args.map((a: any) => sPrint(a, 0)).join(", ") + ")"; break;
    case "arr": out = "[" + node.items.map((a: any) => sPrint(a, 0)).join(", ") + "]"; break;
    case "obj": out = "{" + node.props.map((kv: any) => kv[0] + ": " + sPrint(kv[1], 0)).join(", ") + "}"; break;
    default: out = "";
  }
  return p < parentPrec ? "(" + out + ")" : out;
}

function toSym(v: any): any {
  if (isSym(v)) return v;
  if (v === undefined || v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") return symLit(v);
  if (Array.isArray(v)) return sym("arr", { items: v.map(toSym) });
  if (typeof v === "object" && !v.$closure) {
    return sym("obj", { props: Object.keys(v).map(k => [k, toSym(v[k])]) });
  }
  return symLit("undefined");
}

/* ======================= 作用域 ======================= */

class Env {
  public vars: Map<string, any> = new Map();
  public parent: any;

  constructor(parent: any = null) {
    this.parent = parent;
  }

  get(name: string): any {
    let e: any = this;
    while (e) {
      if (e.vars.has(name)) return e.vars.get(name);
      e = e.parent;
    }
    return undefined;
  }

  set(name: string, value: any) {
    let e: any = this;
    while (e) {
      if (e.vars.has(name)) {
        e.vars.set(name, value);
        return;
      }
      e = e.parent;
    }
    this.vars.set(name, value);
  }

  declare(name: string, value: any) {
    this.vars.set(name, value);
  }
}

class ReturnSignal {
  public value: any;
  constructor(value: any) {
    this.value = value;
  }
}

/* ======================= 符号解释器 ======================= */

class SkylineInterp {
  public conds: Array<{ key: string; neg: boolean }> = [];
  public containers: Array<{ children: any[]; baseDepth: number }> = [];
  public loopCounter = 0;

  cur(): { children: any[]; baseDepth: number } {
    return this.containers[this.containers.length - 1];
  }

  pushCond(symNode: any, truthy: boolean) {
    let s = symNode;
    let neg = !truthy;
    while (isSym(s) && s.kind === "un" && s.op === "!") {
      s = s.arg;
      neg = !neg;
    }
    this.conds.push({ key: sPrint(s, 0), neg });
  }

  popCond() {
    this.conds.pop();
  }

  /* ---------------- 语句 ---------------- */

  evalStmt(node: any, env: Env): any {
    if (!node) return;
    switch (node.type) {
      case "BlockStatement": {
        for (const st of node.body) this.evalStmt(st, env);
        return;
      }
      case "EmptyStatement":
      case "DebuggerStatement":
        return;
      case "ExpressionStatement":
        this.evalExpr(node.expression, env);
        return;
      case "VariableDeclaration": {
        for (const d of node.declarations) {
          const v = d.init ? this.evalExpr(d.init, env) : undefined;
          this.bindPattern(d.id, v, env);
        }
        return;
      }
      case "FunctionDeclaration": {
        env.declare(node.id.name, this.makeClosure(node, env));
        return;
      }
      case "IfStatement": {
        const v = this.evalExpr(node.test, env);
        if (isSym(v)) {
          this.pushCond(v, true);
          try {
            this.evalStmt(node.consequent, env);
          } finally {
            this.popCond();
          }
          if (node.alternate) {
            this.pushCond(v, false);
            try {
              this.evalStmt(node.alternate, env);
            } finally {
              this.popCond();
            }
          }
          return;
        }
        if (v) this.evalStmt(node.consequent, env);
        else if (node.alternate) this.evalStmt(node.alternate, env);
        return;
      }
      case "ReturnStatement": {
        throw new ReturnSignal(node.argument ? this.evalExpr(node.argument, env) : undefined);
      }
      case "ForStatement": {
        if (node.init) {
          if (node.init.type === "VariableDeclaration") this.evalStmt(node.init, env);
          else this.evalExpr(node.init, env);
        }
        let guard = 0;
        while (guard++ < 100) {
          const t = node.test ? this.evalExpr(node.test, env) : true;
          if (isSym(t)) throw new Error("symbolic for-loop is not supported");
          if (!t) break;
          this.evalStmt(node.body, env);
          if (node.update) this.evalExpr(node.update, env);
        }
        return;
      }
      default:
        throw new Error("unsupported statement " + node.type);
    }
  }

  bindPattern(pattern: any, value: any, env: Env) {
    if (!pattern) return;
    switch (pattern.type) {
      case "Identifier":
        env.declare(pattern.name, value);
        return;
      case "AssignmentPattern": {
        let v = value;
        if (v === undefined) v = this.evalExpr(pattern.right, env);
        this.bindPattern(pattern.left, v, env);
        return;
      }
      case "ArrayPattern": {
        const arr = Array.isArray(value) ? value : [];
        pattern.elements.forEach((el: any, i: number) => {
          if (el) this.bindPattern(el, arr[i], env);
        });
        return;
      }
      case "ObjectPattern": {
        for (const prop of pattern.properties) {
          const key = prop.key.name !== undefined ? prop.key.name : prop.key.value;
          const v = value && typeof value === "object" ? value[key] : undefined;
          this.bindPattern(prop.value, v, env);
        }
        return;
      }
      case "RestElement":
        this.bindPattern(pattern.argument, value, env);
        return;
      default:
        return;
    }
  }

  makeClosure(node: any, env: Env): any {
    return {
      $closure: true,
      params: node.params || [],
      body: node.body,
      env,
      isArrow: node.type === "ArrowFunctionExpression",
    };
  }

  callClosure(cl: any, args: any[]): any {
    if (!cl || !cl.$closure) throw new Error("not a closure");
    const env = new Env(cl.env);
    cl.params.forEach((p: any, i: number) => this.bindPattern(p, args[i], env));
    try {
      if (cl.isArrow && cl.body.type !== "BlockStatement") return this.evalExpr(cl.body, env);
      return this.evalStmt(cl.body, env);
    } catch (e) {
      if (e instanceof ReturnSignal) return e.value;
      throw e;
    }
  }

  /* ---------------- 表达式 ---------------- */

  evalExpr(node: any, env: Env): any {
    switch (node.type) {
      case "Literal":
        return node.value;
      case "Identifier": {
        if (node.name === "undefined") return undefined;
        return env.get(node.name);
      }
      case "ThisExpression":
        return undefined;
      case "TemplateLiteral": {
        const parts: any[] = [];
        for (let i = 0; i < node.quasis.length; i++) {
          const q = node.quasis[i].value.cooked;
          if (q) parts.push(q);
          if (i < node.expressions.length) parts.push(this.evalExpr(node.expressions[i], env));
        }
        return this.makeConcatParts(parts);
      }
      case "ArrayExpression": {
        const arr: any[] = [];
        for (const el of node.elements) {
          if (!el) {
            arr.push(undefined);
            continue;
          }
          if (el.type === "SpreadElement") {
            const v = this.evalExpr(el.argument, env);
            if (Array.isArray(v)) arr.push(...v);
            else arr.push(v);
          } else {
            arr.push(this.evalExpr(el, env));
          }
        }
        return arr;
      }
      case "ObjectExpression": {
        const obj: Record<string, any> = {};
        for (const prop of node.properties) {
          if (prop.type === "SpreadElement") {
            Object.assign(obj, this.evalExpr(prop.argument, env));
            continue;
          }
          let k: string;
          if (!prop.computed && prop.key.name !== undefined) k = prop.key.name;
          else if (prop.key.value !== undefined) k = prop.key.value;
          else k = sPrint(this.evalExpr(prop.key, env), 0);
          obj[k] = this.evalExpr(prop.value, env);
        }
        return obj;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return this.makeClosure(node, env);
      case "MemberExpression": {
        const obj = this.evalExpr(node.object, env);
        let prop: any;
        if (node.computed) prop = this.evalExpr(node.property, env);
        else prop = node.property.name;
        if (obj && typeof obj === "object" && obj.$data === true) {
          if (!node.computed && typeof prop === "string") return symPath(prop);
          if (typeof prop === "number") return symMember(symPath("data"), prop, true);
          if (isSym(prop)) return symMember(symPath("data"), prop, true);
          return symPath(String(prop));
        }
        if (obj === undefined || obj === null) return undefined;
        if (isSym(obj)) {
          if (!node.computed) return this.makeMemberSym(obj, prop, false);
          if (!isSym(prop) && (typeof prop === "string" || typeof prop === "number")) return this.makeMemberSym(obj, prop, true);
          return symMember(obj, prop, true);
        }
        return obj[prop];
      }
      case "CallExpression": {
        const callee = this.evalExpr(node.callee, env);
        const args: any[] = [];
        for (const a of node.arguments) {
          if (a.type === "SpreadElement") {
            const v = this.evalExpr(a.argument, env);
            if (Array.isArray(v)) args.push(...v);
            else args.push(v);
          } else {
            args.push(this.evalExpr(a, env));
          }
        }
        if (isSym(callee)) return symCall(callee, args.map(toSym));
        if (callee && callee.$closure) return this.callClosure(callee, args);
        if (typeof callee === "function") return callee.apply(null, args);
        throw new Error("call non-function: " + (callee === undefined ? "undefined" : typeof callee));
      }
      case "NewExpression": {
        const callee = this.evalExpr(node.callee, env);
        const args = node.arguments.map((a: any) => this.evalExpr(a, env));
        if (callee === Array) return new Array(args[0] !== undefined ? args[0] : 0);
        if (callee === Object) return {};
        if (callee && callee.$closure) {
          const r = this.callClosure(callee, args);
          return r && typeof r === "object" ? r : {};
        }
        return {};
      }
      case "UnaryExpression": {
        const v = this.evalExpr(node.argument, env);
        switch (node.operator) {
          case "!": return isSym(v) ? symUn("!", v) : !v;
          case "-": return isSym(v) ? symUn("-", v) : -v;
          case "+": return isSym(v) ? v : +v;
          case "typeof": return typeof v;
          case "void": return undefined;
          case "~": return isSym(v) ? symUn("~", v) : ~v;
          default: throw new Error("unsupported unary op " + node.operator);
        }
      }
      case "BinaryExpression": {
        const a = this.evalExpr(node.left, env);
        const b = this.evalExpr(node.right, env);
        return this.makeBin(node.operator, a, b);
      }
      case "LogicalExpression": {
        const a = this.evalExpr(node.left, env);
        if (isSym(a)) {
          const b = this.evalExpr(node.right, env);
          return symBin(node.operator === "??" ? "||" : node.operator, a, toSym(b));
        }
        if (node.operator === "&&") return a ? this.evalExpr(node.right, env) : a;
        if (node.operator === "||") return a ? a : this.evalExpr(node.right, env);
        if (node.operator === "??") return a === undefined || a === null ? this.evalExpr(node.right, env) : a;
        throw new Error("unsupported logical op " + node.operator);
      }
      case "ConditionalExpression": {
        const t = this.evalExpr(node.test, env);
        if (isSym(t)) {
          const c = this.evalExpr(node.consequent, env);
          const a = this.evalExpr(node.alternate, env);
          return symCond(t, toSym(c), toSym(a));
        }
        return t ? this.evalExpr(node.consequent, env) : this.evalExpr(node.alternate, env);
      }
      case "AssignmentExpression":
        return this.evalAssign(node, env);
      case "SequenceExpression": {
        let r: any;
        for (const e of node.expressions) r = this.evalExpr(e, env);
        return r;
      }
      case "UpdateExpression": {
        const target = node.argument;
        if (target.type === "Identifier") {
          const old = env.get(target.name);
          if (isSym(old)) throw new Error("symbolic update expression is not supported");
          const nv = node.operator === "++" ? old + 1 : old - 1;
          env.set(target.name, nv);
          return node.prefix ? nv : old;
        }
        throw new Error("unsupported update target");
      }
      case "SpreadElement":
        return this.evalExpr(node.argument, env);
      default:
        throw new Error("unsupported expression " + node.type);
    }
  }

  makeMemberSym(obj: any, prop: any, computed: boolean): any {
    if (!computed && isSym(obj) && obj.kind === "path" && /^[A-Za-z_$][\w$]*$/.test(prop)) {
      return symPath(obj.name + "." + prop);
    }
    if (computed && isSym(obj) && obj.kind === "path") {
      if (typeof prop === "number") return symPath(obj.name + "[" + prop + "]");
      if (typeof prop === "string" && /^[A-Za-z_$][\w$]*$/.test(prop)) return symPath(obj.name + "." + prop);
    }
    return symMember(obj, prop, computed);
  }

  makeBin(op: string, a: any, b: any): any {
    if (!isSym(a) && !isSym(b)) return this.applyOp(op, a, b);
    if (op === "+") {
      const aStr = typeof a === "string" || (isSym(a) && (a.kind === "concat" || (a.kind === "lit" && typeof a.value === "string")));
      const bStr = typeof b === "string" || (isSym(b) && (b.kind === "concat" || (b.kind === "lit" && typeof b.value === "string")));
      if (aStr || bStr) return this.makeConcatParts([a, b]);
    }
    if (op === "===" || op === "==" || op === "!==" || op === "!=") {
      const s = this.simplifyEq(op, toSym(a), toSym(b));
      if (s) return s;
    }
    return symBin(op, toSym(a), toSym(b));
  }

  /**
   * 编译产物里经常出现类似 (cond ? 1 : 0) === 1 或 (a ? 1 : b ? 2 : 0) === 2,
   * 这里把「三元表达式与常量比较」还原成其条件表达式本身
   */
  simplifyEq(op: string, left: any, right: any): any {
    const strictNeg = op === "!==" || op === "!=";
    const tryOne = (condNode: any, otherNode: any): any => {
      if (!isSym(condNode) || condNode.kind !== "cond") return null;
      const res: any = this.findCond(condNode, otherNode);
      if (!res) return null;
      return strictNeg ? symUn("!", res) : res;
    };
    const r = tryOne(left, right) || tryOne(right, left);
    return r;
  }

  eqNode(x: any, y: any): boolean {
    if (isSym(x) && isSym(y)) return sPrint(x, 0) === sPrint(y, 0);
    if (!isSym(x) && !isSym(y)) return x === y;
    if (isSym(x)) return x.kind === "lit" && x.value === y;
    if (isSym(y)) return y.kind === "lit" && y.value === x;
    return false;
  }

  /** 在三元表达式链中寻找取值为 target 的分支条件 */
  findCond(condNode: any, target: any): any {
    if (!isSym(condNode) || condNode.kind !== "cond") return null;
    if (this.eqNode(condNode.cons, target)) return condNode.test;
    if (this.eqNode(condNode.alt, target)) return symUn("!", condNode.test);
    if (isSym(condNode.cons) && condNode.cons.kind === "cond") {
      const r = this.findCond(condNode.cons, target);
      if (r) return symBin("&&", condNode.test, r);
    }
    if (isSym(condNode.alt) && condNode.alt.kind === "cond") {
      const r = this.findCond(condNode.alt, target);
      if (r) return symBin("&&", symUn("!", condNode.test), r);
    }
    return null;
  }

  applyOp(op: string, a: any, b: any): any {
    switch (op) {
      case "+": return a + b;
      case "-": return a - b;
      case "*": return a * b;
      case "/": return a / b;
      case "%": return a % b;
      case "**": return a ** b;
      case "==": return a == b;
      case "===": return a === b;
      case "!=": return a != b;
      case "!==": return a !== b;
      case "<": return a < b;
      case ">": return a > b;
      case "<=": return a <= b;
      case ">=": return a >= b;
      case "&": return a & b;
      case "|": return a | b;
      case "^": return a ^ b;
      case "<<": return a << b;
      case ">>": return a >> b;
      case ">>>": return a >>> b;
      case "in": return a in b;
      case "instanceof": return a instanceof b;
      default: throw new Error("unsupported binary op " + op);
    }
  }

  makeConcatParts(list: any[]): any {
    const out: any[] = [];
    const pushPart = (p: any): void => {
      if (isSym(p)) {
        if (p.kind === "concat") {
          p.parts.forEach(pushPart);
          return;
        }
        if (p.kind === "lit") {
          pushPart(p.value);
          return;
        }
        out.push(p);
        return;
      }
      if (p === undefined || p === null) {
        pushPart("");
        return;
      }
      if (typeof p === "string") {
        if (out.length && typeof out[out.length - 1] === "string") out[out.length - 1] += p;
        else out.push(p);
        return;
      }
      if (typeof p === "number" || typeof p === "boolean") {
        pushPart(String(p));
        return;
      }
      if (Array.isArray(p)) {
        p.forEach(pushPart);
        return;
      }
      pushPart(String(p));
    };
    list.forEach(pushPart);
    if (out.every(x => typeof x === "string")) return out.join("");
    return symConcat(out);
  }

  evalAssign(node: any, env: Env): any {
    const op = node.operator;
    const target = node.left;
    const rhs = (): any => this.evalExpr(node.right, env);
    if (target.type === "Identifier") {
      const cur = env.get(target.name);
      let v: any;
      if (op === "=") v = rhs();
      else if (op === "&&=") v = isSym(cur) ? symBin("&&", cur, rhs()) : cur ? rhs() : cur;
      else if (op === "||=") v = isSym(cur) ? symBin("||", cur, rhs()) : cur ? cur : rhs();
      else if (op === "??=") v = cur === undefined || cur === null ? rhs() : cur;
      else v = this.makeBin(op.slice(0, -1), cur, rhs());
      env.set(target.name, v);
      return v;
    }
    if (target.type === "MemberExpression") {
      const obj = this.evalExpr(target.object, env);
      const prop = target.computed ? this.evalExpr(target.property, env) : target.property.name;
      let v: any;
      if (op === "=") v = rhs();
      else {
        const cur = obj[prop];
        const rv = rhs();
        if (op === "&&=") v = cur ? rv : cur;
        else if (op === "||=") v = cur ? cur : rv;
        else if (op === "??=") v = cur === undefined || cur === null ? rv : cur;
        else v = this.makeBin(op.slice(0, -1), cur, rv);
      }
      try {
        obj[prop] = v;
      } catch (e) {
        /* 忽略只读属性赋值 */
      }
      return v;
    }
    throw new Error("unsupported assignment target " + target.type);
  }
}

/* ======================= 格式化 ======================= */

function escAttrText(s: any): string {
  return String(s).replace(/"/g, "&quot;");
}
function escTextLit(s: any): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeExprInAttr(e: any): string {
  return String(e).replace(/"/g, "&quot;");
}
function isIdentName(k: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(k);
}
function kebab(name: string): string {
  return String(name).replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[_\s]+/g, "-").toLowerCase();
}

function serializeLiteral(v: any): string {
  if (isSym(v)) return sPrint(v, 0);
  if (typeof v === "string") return pQuote(v);
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return "[" + v.map(serializeLiteral).join(", ") + "]";
  if (typeof v === "object") {
    const keys = Object.keys(v).filter(k => !k.startsWith("$"));
    return "{" + keys.map(k => (isIdentName(k) ? k : pQuote(k)) + ": " + serializeLiteral(v[k])).join(", ") + "}";
  }
  return "null";
}

function fmtMixedParts(parts: any[], escFn: (s: any) => string): string {
  return parts.map(p => {
    if (typeof p === "string") return escFn(p);
    if (isSym(p)) return "{{" + escapeExprInAttr(sPrint(p, 0)) + "}}";
    if (p === undefined || p === null) return "";
    return escFn(String(p));
  }).join("");
}

function fmtAttrValue(v: any): string | null {
  if (v === undefined || v === null) return null;
  if (isSym(v)) {
    if (v.kind === "concat") return fmtMixedParts(v.parts, escAttrText);
    return "{{" + escapeExprInAttr(sPrint(v, 0)) + "}}";
  }
  if (typeof v === "string") return escAttrText(v);
  if (typeof v === "boolean" || typeof v === "number") return "{{" + v + "}}";
  if (Array.isArray(v) || typeof v === "object") return "{{" + escapeExprInAttr(serializeLiteral(v)) + "}}";
  return escAttrText(String(v));
}

function fmtTextValue(v: any): string {
  if (v === undefined || v === null) return "";
  if (isSym(v)) {
    if (v.kind === "concat") return fmtMixedParts(v.parts, escTextLit);
    if (v.kind === "lit") return escTextLit(v.value === undefined || v.value === null ? "" : String(v.value));
    return "{{" + sPrint(v, 0) + "}}";
  }
  if (typeof v === "string") return escTextLit(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function collectClassParts(v: any, out: any[]) {
  if (v === undefined || v === null) return;
  if (Array.isArray(v)) {
    v.forEach(x => collectClassParts(x, out));
    return;
  }
  if (isSym(v)) {
    if (v.kind === "concat") {
      v.parts.forEach(p => collectClassParts(p, out));
      return;
    }
    if (v.kind === "lit") {
      collectClassParts(v.value, out);
      return;
    }
    out.push({ sym: v });
    return;
  }
  if (typeof v === "string") {
    if (v.trim()) out.push({ text: v });
    return;
  }
  if (typeof v === "number") out.push({ text: String(v) });
}

/* ======================= 模板运行时模拟 ======================= */

function makeBuilder(interp: SkylineInterp) {
  const dataRoot = { $data: true };

  function setAttr(node: any, name: string, val: any) {
    const s = fmtAttrValue(val);
    if (s === null) return;
    const idx = node.attrs.findIndex((a: any[]) => a[0] === name);
    if (idx >= 0) node.attrs[idx][1] = s;
    else node.attrs.push([name, s]);
  }

  function setClass(node: any, val: any) {
    const parts: any[] = [];
    collectClassParts(val, parts);
    if (!parts.length) return;
    const str = parts
      .map(p => p.text !== undefined ? escAttrText(p.text).replace(/\s+/g, " ") : "{{" + escapeExprInAttr(sPrint(p.sym, 0)) + "}}")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const idx = node.attrs.findIndex((a: any[]) => a[0] === "class");
    if (idx >= 0) node.attrs[idx][1] = (node.attrs[idx][1] + " " + str).trim();
    else node.attrs.push(["class", str]);
  }

  function appendStyle(node: any, styleVal: any) {
    const s = fmtAttrValue(styleVal);
    if (s === null) return;
    const idx = node.attrs.findIndex((a: any[]) => a[0] === "style");
    if (idx >= 0) node.attrs[idx][1] = node.attrs[idx][1] + s;
    else node.attrs.push(["style", s]);
  }

  function setEvent(node: any, name: string, val: any) {
    if (val === undefined || val === null) return;
    const s = fmtAttrValue(val);
    const attrName = "bind:" + name;
    const idx = node.attrs.findIndex((a: any[]) => a[0] === attrName);
    if (idx >= 0) node.attrs[idx][1] = s;
    else node.attrs.push([attrName, s]);
  }

  const runtime = {
    c: (node: any, val: any) => setClass(node, val),
    m: (node: any, ..._args: any[]) => { /* 未知语义, 忽略 */ },
    r: (node: any, name: string, val: any) => setAttr(node, name, val),
    y: (node: any, styleVal: any) => appendStyle(node, styleVal),
    i: (node: any, val: any) => setAttr(node, "id", val),
    d: (node: any, name: string, val: any) => setAttr(node, "data-" + kebab(name), val),
    v: (node: any, name: string, val: any) => setEvent(node, name, val),
    p: (node: any, name: string, val: any) => setAttr(node, name, val),
    devArgs: (node: any) => {
      node.devArgs = node.devArgs || {};
      return node.devArgs;
    },
    setEventListenerWrapper: (_fn: any) => {},
    setFnFilter: (_a: any, _b: any) => {},
  };

  function T(this: any, value: any, _updater?: any) {
    const parent = interp.cur();
    if (arguments.length === 0 || value === undefined) return;
    const text = fmtTextValue(value);
    if (text === "") return;
    parent.children.push({ node: { type: "text", text }, conds: interp.conds.slice(parent.baseDepth) });
  }

  function E(tag: string, _props: any, setup: any, child: any) {
    const parent = interp.cur();
    const node: any = { type: "el", tag, attrs: [], children: [] };
    parent.children.push({ node, conds: interp.conds.slice(parent.baseDepth) });
    interp.containers.push({ children: node.children, baseDepth: interp.conds.length });
    try {
      if (setup) {
        if (setup.$closure) interp.callClosure(setup, [node, true]);
        else if (typeof setup === "function") setup(node, true);
      }
      if (child) {
        if (child.$closure) interp.callClosure(child, [true, T, E, B, F, S, J]);
        else if (typeof child === "function") child(true, T, E, B, F, S, J);
      }
    } finally {
      interp.containers.pop();
    }
    return node;
  }

  function B(_sel: any, fn: any) {
    if (fn && fn.$closure) return interp.callClosure(fn, [true, T, E, B, F, S, J]);
    if (typeof fn === "function") return fn(true, T, E, B, F, S, J);
    return undefined;
  }

  function F(list: any, key: any, _oldList: any, _path: any, fn: any) {
    const parent = interp.cur();
    const idx = ++interp.loopCounter;
    const itemName = idx === 1 ? "item" : "item" + idx;
    const indexName = idx === 1 ? "index" : "index" + idx;
    const node: any = { type: "for", list, key, itemName, indexName, children: [] };
    parent.children.push({ node, conds: interp.conds.slice(parent.baseDepth) });
    interp.containers.push({ children: node.children, baseDepth: interp.conds.length });
    try {
      const args = [true, symPath(itemName), symPath(indexName), undefined, undefined, [], T, E, B, F, S, J];
      if (fn && fn.$closure) interp.callClosure(fn, args);
      else if (typeof fn === "function") fn.apply(null, args);
    } finally {
      interp.containers.pop();
    }
  }

  function S(name: any) {
    const parent = interp.cur();
    let nm = "";
    let nmExpr: any = null;
    if (isSym(name)) nmExpr = name;
    else if (name === undefined || name === null) nm = "";
    else if (typeof name === "string") nm = name;
    else if (typeof name !== "object") nm = String(name);
    parent.children.push({ node: { type: "slot", name: nm, nameExpr: nmExpr }, conds: interp.conds.slice(parent.baseDepth) });
  }

  function J(fn: any) {
    if (fn && fn.$closure) return interp.callClosure(fn, [true, T, E, B, F, S, J]);
    if (typeof fn === "function") return fn(true, T, E, B, F, S, J);
    return undefined;
  }

  return { runtime, T, E, B, F, S, J, dataRoot };
}

function makeGlobalEnv(interp: SkylineInterp, moduleLoader?: (route: string) => any): Env {
  const env = new Env(null);
  const Qobj: any = new Proxy({}, { get() { return () => false; } });
  const Rmap: any = new Proxy({}, {
    get(_t, prop) {
      return () => symPath(String(prop).split("/").pop().replace(/[^\w$]/g, "_"));
    }
  });
  const requireStub = (_name: string) => ({});
  const Dfn = function (name: string, factory: any) {
    let exportsObj: any = {};
    try {
      if (typeof factory === "function") {
        const module: any = { exports: {} };
        factory(requireStub, module.exports, module);
        exportsObj = module.exports || {};
      } else if (factory && factory.$closure) {
        const module: any = { exports: {} };
        interp.callClosure(factory, [requireStub, module.exports, module]);
        exportsObj = module.exports || {};
      }
    } catch (e) {
      /* 忽略模块内部错误 */
    }
    return function () {
      if (exportsObj && Object.keys(exportsObj).length) return exportsObj;
      return symPath(String(name).split("#").pop().replace(/[^\w$]/g, "_") || "module");
    };
  };
  env.declare("undefined", undefined);
  env.declare("Object", Object);
  env.declare("Array", Array);
  env.declare("JSON", JSON);
  env.declare("Math", Math);
  env.declare("String", String);
  env.declare("Number", Number);
  env.declare("Boolean", Boolean);
  env.declare("parseInt", parseInt);
  env.declare("parseFloat", parseFloat);
  env.declare("isNaN", isNaN);
  env.declare("isFinite", isFinite);
  env.declare("encodeURIComponent", encodeURIComponent);
  env.declare("decodeURIComponent", decodeURIComponent);
  // batchAddCompiledTemplate 外层函数参数提供的运行时工具
  env.declare("X", (x: any) => x);
  env.declare("Y", (x: any) => x);
  env.declare("Z", (..._a: any[]) => false);
  env.declare("Q", Qobj);
  env.declare("gdc", function () { return {}; });
  env.declare("D", Dfn);
  env.declare("R", Rmap);
  // 共享模板表: G["route"] 指向其它模板模块(其 _ 属性为模板函数映射表), 按需懒加载
  const gCache: Record<string, any> = {};
  const Gobj: any = new Proxy({}, {
    get(_t, prop) {
      const route = String(prop);
      if (route in gCache) return gCache[route];
      let mod: any = undefined;
      if (moduleLoader) {
        try {
          mod = moduleLoader(route);
        } catch (e) {
          mod = undefined;
        }
      }
      gCache[route] = mod;
      return mod;
    }
  });
  env.declare("G", Gobj);
  // 函数过滤器包装: P(fn) / P(expr)(...args)
  env.declare("P", function (fn: any) {
    if (fn && fn.$closure) return fn;
    if (typeof fn === "function") return fn;
    if (isSym(fn)) return function (...args: any[]) { return symCall(fn, args.map(toSym)); };
    return function () { return undefined; };
  });
  return env;
}

/* ======================= 渲染 WXML ======================= */

function formatAttrs(attrs: any[]): string {
  return attrs.map(a => (a[1] === null ? " " + a[0] : " " + a[0] + '="' + a[1] + '"')).join("");
}

function condExpr(conds: Array<{ key: string; neg: boolean }>): string {
  const parts = conds.map(c => {
    const k = c.key;
    const simple = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*|\[[^\]]+\])*$/.test(k);
    if (c.neg) return simple ? "!" + k : "!(" + k + ")";
    if (conds.length > 1 && !simple) return "(" + k + ")";
    return k;
  });
  return parts.join(" && ");
}

function renderEntry(entry: any, depth: number, extraAttrs: any[]): string[] {
  const node = entry.node;
  const ind = "  ".repeat(depth);
  if (node.type === "el") return renderElement(node, depth, extraAttrs);
  if (node.type === "slot") {
    let nm = "";
    if (node.nameExpr) nm = ' name="{{' + escapeExprInAttr(sPrint(node.nameExpr, 0)) + '}}"';
    else if (node.name) nm = ' name="' + escAttrText(node.name) + '"';
    if (extraAttrs.length) return [ind + "<block" + formatAttrs(extraAttrs) + "><slot" + nm + " /></block>"];
    return [ind + "<slot" + nm + " />"];
  }
  if (node.type === "text") {
    if (extraAttrs.length) return [ind + "<block" + formatAttrs(extraAttrs) + ">" + node.text + "</block>"];
    return [ind + node.text];
  }
  if (node.type === "for") {
    const listVal = fmtAttrValue(node.list);
    let keyStr = "";
    if (node.key !== undefined && node.key !== null && node.key !== "") {
      keyStr = ' wx:key="' + escAttrText(isSym(node.key) ? sPrint(node.key, 0) : String(node.key)) + '"';
    }
    const attrs = formatAttrs(extraAttrs)
      + ' wx:for="' + escAttrText(listVal === null ? "" : listVal) + '"'
      + ' wx:for-item="' + node.itemName + '"'
      + ' wx:for-index="' + node.indexName + '"'
      + keyStr;
    const kids = renderChildren(node.children, depth + 1);
    if (!kids.length) return [ind + "<block" + attrs + " />"];
    return [ind + "<block" + attrs + ">", ...kids, ind + "</block>"];
  }
  return [];
}

function renderElement(node: any, depth: number, extraAttrs: any[]): string[] {
  const ind = "  ".repeat(depth);
  const attrs = formatAttrs(extraAttrs) + formatAttrs(node.attrs);
  const kids = node.children || [];
  if (!kids.length) return [ind + "<" + node.tag + attrs + " />"];
  const simpleTexts = kids.every((k: any) => k.node.type === "text" && (!k.conds || !k.conds.length));
  if (simpleTexts) {
    return [ind + "<" + node.tag + attrs + ">" + kids.map((k: any) => k.node.text).join("") + "</" + node.tag + ">"];
  }
  const lines = renderChildren(kids, depth + 1);
  return [ind + "<" + node.tag + attrs + ">", ...lines, ind + "</" + node.tag + ">"];
}

function renderChildren(children: any[], depth: number): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < children.length) {
    const e = children[i];
    const conds: Array<{ key: string; neg: boolean }> = e.conds || [];
    if (!conds.length) {
      out.push(...renderEntry(e, depth, []));
      i++;
      continue;
    }
    const next = children[i + 1];
    // 同一条件的正反两个分支合并为 wx:if / wx:else
    if (
      conds.length === 1 &&
      next && next.conds && next.conds.length === 1 &&
      next.conds[0].key === conds[0].key &&
      next.conds[0].neg === !conds[0].neg
    ) {
      out.push(...renderEntry(e, depth, [["wx:if", "{{" + escapeExprInAttr(condExpr(conds)) + "}}"]]));
      out.push(...renderEntry(next, depth, [["wx:else", null]]));
      i += 2;
      continue;
    }
    out.push(...renderEntry(e, depth, [["wx:if", "{{" + escapeExprInAttr(condExpr(conds)) + "}}"]]));
    i++;
  }
  return out;
}

/* ======================= 对外 API ======================= */

/**
 * 从打包后的 js 代码中提取 Skyline 模板模块
 * 产物形态: 'pages/xxx/xxx':(()=>{var H={};...;return Object.assign(function(R){return H[R]},{_:H})})()
 * */
export function extractSkylineTemplates(source: string): Array<{ route: string; code: string }> {
  const out: Array<{ route: string; code: string }> = [];
  if (!source || source.indexOf("batchAddCompiledTemplate") < 0) return out;
  const PAT = "':(()=>{var H={}";
  let pos = 0;
  while (true) {
    const k = source.indexOf(PAT, pos);
    if (k < 0) break;
    const route = source.slice(source.lastIndexOf("'", k - 1) + 1, k);
    const bodyStart = source.indexOf("{", k + 7);
    let depth = 0;
    let j = bodyStart;
    for (; j < source.length; j++) {
      const c = source[j];
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      } else if (c === "'" || c === '"' || c === "\x60") {
        // 跳过字符串字面量
        const q = c;
        j++;
        while (j < source.length && source[j] !== q) {
          if (source[j] === "\\") j++;
          j++;
        }
      }
    }
    const code = source.slice(k + 2, j) + ")()";
    if (route) out.push({ route, code });
    pos = k + 1;
  }
  return out;
}

/**
 * 反编译单个 Skyline 模板模块为 WXML
 * */
export function decompileSkylineTemplate(src: string, sharedSources?: Record<string, string>): string {
  const interp = new SkylineInterp();
  let globalEnvRef: Env | null = null;
  /* 共享模板表懒加载: 其它模板模块按需在本解释器环境下求值 */
  const moduleLoader = (route: string) => {
    if (!sharedSources || !sharedSources[route]) return undefined;
    try {
      const sharedAst: any = esprima.parseScript(sharedSources[route]);
      return interp.evalExpr(sharedAst.body[0].expression, globalEnvRef as Env);
    } catch (e) {
      return undefined;
    }
  };
  const globalEnv = makeGlobalEnv(interp, moduleLoader);
  globalEnvRef = globalEnv;
  const ast: any = esprima.parseScript(src);
  const expr: any = ast.body[0].expression;
  const mod: any = interp.evalExpr(expr, globalEnv);
  const H = mod && mod._;
  if (!H) throw new Error("未找到模板映射表");
  const builder = makeBuilder(interp);
  const variant = H[""] ? "" : H["body"] ? "body" : Object.keys(H)[0];
  const factory = H[variant];
  if (!factory || !factory.$closure) throw new Error("未找到模板工厂函数: " + variant);
  const res: any = interp.callClosure(factory, [builder.runtime, true, builder.dataRoot, true, undefined]);
  if (!res || !res.C) throw new Error("模板函数未返回根节点构造器");
  const children: any[] = [];
  interp.containers.push({ children, baseDepth: 0 });
  try {
    interp.callClosure(res.C, [true, builder.T, builder.E, builder.B, builder.F, builder.S, builder.J]);
  } finally {
    interp.containers.pop();
  }
  return renderChildren(children, 0).join("\n") + "\n";
}

/**
 * 安全版: 反编译失败时返回空字符串, 不影响整体反编译流程
 * */
export function tryDecompileSkylineWxml(src: string, sharedSources?: Record<string, string>): string {
  try {
    return decompileSkylineTemplate(src, sharedSources);
  } catch (e: any) {
    if (process.env.WEDECODE_SKYLINE_DEBUG) console.error(e && e.stack);
    console.error("[tryDecompileSkylineWxml]", e && e.message);
    return "";
  }
}
