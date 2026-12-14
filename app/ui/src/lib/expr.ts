// Expression parser (port of query.py) used for instant syntax feedback in the Advanced
// editor and by the mock backend. The Rust core is still the authority on every count.

export type Node =
  | { kind: "ref"; code: string }
  | { kind: "not"; child: Node }
  | { kind: "and"; children: Node[] }
  | { kind: "or"; children: Node[] };

type Tok = { t: "(" | ")" | "AND" | "OR" | "NOT" } | { t: "REF"; v: string };

export class ExpressionError extends Error {}

function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  const s = text.trim();
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "(" || c === ")") {
      out.push({ t: c });
      i++;
    } else if (c === '"') {
      let v = "";
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === "\\" && i + 1 < s.length) {
          v += s[i + 1];
          i += 2;
        } else if (s[i] === '"') {
          closed = true;
          i++;
          break;
        } else v += s[i++];
      }
      if (!closed) throw new ExpressionError("A quote is not closed");
      out.push({ t: "REF", v });
    } else {
      let w = "";
      while (i < s.length && !/[\s()"]/.test(s[i])) w += s[i++];
      const up = w.toUpperCase();
      out.push(up === "AND" || up === "OR" || up === "NOT" ? { t: up } : { t: "REF", v: w });
    }
  }
  return out;
}

export function parse(text: string): Node {
  const toks = tokenize(text);
  if (toks.length === 0) throw new ExpressionError("Empty expression");
  let i = 0;
  const peek = () => toks[i]?.t;
  const expr = (): Node => {
    const items = [term()];
    while (peek() === "OR") {
      i++;
      items.push(term());
    }
    return items.length === 1 ? items[0] : { kind: "or", children: items };
  };
  const term = (): Node => {
    const items = [factor()];
    while (peek() === "AND") {
      i++;
      items.push(factor());
    }
    return items.length === 1 ? items[0] : { kind: "and", children: items };
  };
  const factor = (): Node => {
    const tok = toks[i];
    if (!tok) throw new ExpressionError("The expression ends too early");
    if (tok.t === "NOT") {
      i++;
      return { kind: "not", child: factor() };
    }
    if (tok.t === "(") {
      i++;
      const n = expr();
      if (toks[i]?.t !== ")") throw new ExpressionError("A bracket is not closed");
      i++;
      return n;
    }
    if (tok.t === "REF") {
      i++;
      return { kind: "ref", code: tok.v };
    }
    throw new ExpressionError(`Unexpected ${tok.t}`);
  };
  const node = expr();
  if (i !== toks.length) throw new ExpressionError(`Unexpected ${toks[i].t === "REF" ? (toks[i] as { v: string }).v : toks[i].t}`);
  return node;
}

export function refs(n: Node, out = new Set<string>()): Set<string> {
  if (n.kind === "ref") out.add(n.code);
  else if (n.kind === "not") refs(n.child, out);
  else n.children.forEach((c) => refs(c, out));
  return out;
}

/** Evaluate over plain Sets (mock backend only; the core uses Roaring bitmaps). */
export function evaluate(n: Node, get: (code: string) => Set<number>, universe: () => Set<number>): Set<number> {
  switch (n.kind) {
    case "ref":
      return new Set(get(n.code));
    case "not": {
      const x = evaluate(n.child, get, universe);
      return new Set([...universe()].filter((k) => !x.has(k)));
    }
    case "or": {
      const out = new Set<number>();
      for (const c of n.children) for (const k of evaluate(c, get, universe)) out.add(k);
      return out;
    }
    case "and": {
      const pos = n.children.filter((c) => c.kind !== "not").map((c) => evaluate(c, get, universe));
      const neg = n.children.filter((c): c is { kind: "not"; child: Node } => c.kind === "not");
      let out = pos.length ? pos.reduce((a, b) => new Set([...a].filter((k) => b.has(k)))) : universe();
      for (const c of neg) {
        const x = evaluate(c.child, get, universe);
        out = new Set([...out].filter((k) => !x.has(k)));
      }
      return out;
    }
  }
}
