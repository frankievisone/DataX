// Display helpers. Masking normally happens in the core (preview returns masked values
// unless reveal); these copies exist for the mock backend and for opt-out lists, and must
// match engine/audience_engine/store.py (checked by tests/golden/ui_cases.json).

export function maskEmail(v: string | null): string | null {
  if (!v || !v.includes("@")) return v;
  const at = v.indexOf("@");
  const user = v.slice(0, at);
  const dom = v.slice(at + 1);
  const dot = dom.lastIndexOf(".");
  const host = dot >= 0 ? dom.slice(0, dot) : "";
  const tld = dot >= 0 ? dom.slice(dot + 1) : dom;
  const chars = [...user];
  return `${chars.slice(0, 2).join("")}****${chars.slice(-1).join("")}@${[...host].slice(0, 1).join("")}****.${tld}`;
}

export function maskPhone(v: string | null): string | null {
  return v && v.length >= 4 ? `(***) ***-${v.slice(-4)}` : v;
}

/** 2_134_567 -> "2.1M", 45_210 -> "45.2K", 812 -> "812". */
export function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return n.toLocaleString("en-US");
}

export function full(n: number): string {
  return n.toLocaleString("en-US");
}
