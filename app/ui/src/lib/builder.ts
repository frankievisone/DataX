// Audience builder groups -> expression string.
// Port of engine/audience_engine/builder.py; checked against tests/golden/ui_cases.json.
//   - groups combine with AND; traits inside a group combine with OR
//   - an exclusion group becomes AND NOT (any of ...)

export interface Group {
  id: string;
  traits: { code: string; label: string }[];
  exclude?: boolean;
}

const SAFE_BARE = new Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._=-:/>&+'".split(""),
);

export function quote(code: string): string {
  const bare =
    code.length > 0 &&
    [...code].every((c) => SAFE_BARE.has(c)) &&
    !["AND", "OR", "NOT"].includes(code.toUpperCase());
  if (bare) return code;
  return '"' + code.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

/** Returns the expression, or null for "everyone" (no traits chosen). */
export function compileGroups(groups: { traits: (string | { code: string })[]; exclude?: boolean }[]): string | null {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const g of groups) {
    const codes = [...new Set(g.traits.map((t) => (typeof t === "string" ? t : t.code)).filter(Boolean))].map(quote);
    if (codes.length === 0) continue;
    const part = codes.length === 1 ? codes[0] : "(" + codes.join(" OR ") + ")";
    (g.exclude ? exclude : include).push(part);
  }
  if (include.length === 0 && exclude.length === 0) return null;
  return [...include, ...exclude.map((p) => `NOT ${p}`)].join(" AND ");
}

/** Plain-words version of the groups using trait labels, e.g.
 *  "Homeowner AND (Researching solar panels OR Researching electric vehicles) AND NOT Renter". */
export function describeGroups(groups: Group[]): string {
  const part = (g: Group) => {
    const labels = [...new Map(g.traits.map((t) => [t.code, t.label])).values()];
    return labels.length === 1 ? labels[0] : `(${labels.join(" OR ")})`;
  };
  const inc = groups.filter((g) => !g.exclude && g.traits.length).map(part);
  const exc = groups.filter((g) => g.exclude && g.traits.length).map((g) => `NOT ${part(g)}`);
  const all = [...inc, ...exc];
  return all.length ? all.join(" AND ") : "Everyone";
}
