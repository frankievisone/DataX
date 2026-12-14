// Audience builder state and the hooks screens share.
import { useEffect, useRef, useState } from "react";
import { api, type Audience, type Entity, type SavedAudience } from "./api";
import { compileGroups, groupsFromExpr, type Group } from "./lib/builder";

export type Mode = "person" | "business" | "people_at_business";

export interface BuilderState {
  mode: Mode;
  /** Groups for the main entity (people, or businesses in business mode). */
  groups: Group[];
  /** People at businesses: groups describing the employer. */
  employerGroups: Group[];
  /** Advanced mode: the raw expressions below are used instead of the groups. */
  advanced: boolean;
  rawExpr: string;
  rawEmployerExpr: string;
}

let nextId = 1;
export const newGroup = (exclude = false, location = false): Group => ({ id: `g${nextId++}`, traits: [], exclude, location });

export const emptyBuilder = (mode: Mode = "person"): BuilderState => ({
  mode,
  groups: [newGroup()],
  employerGroups: [newGroup()],
  advanced: false,
  rawExpr: "",
  rawEmployerExpr: "",
});

const orNull = (s: string) => (s.trim() ? s.trim() : null);

export function toAudience(b: BuilderState): Audience {
  const expr = b.advanced ? orNull(b.rawExpr) : compileGroups(b.groups);
  if (b.mode === "business") return { entity: "business", expr, employer_expr: null };
  if (b.mode === "people_at_business")
    return { entity: "person", expr, employer_expr: b.advanced ? orNull(b.rawEmployerExpr) : compileGroups(b.employerGroups) };
  return { entity: "person", expr, employer_expr: null };
}

/** Groups for an expression, or null when it can't be shown as groups. Labels start as the
 *  trait codes; `withLabels` fills in the real labels afterwards. */
export function groupsFor(expr: string | null): Group[] | null {
  const g = groupsFromExpr(expr);
  if (!g) return null;
  const groups = g.map((x) => ({
    ...newGroup(x.exclude, x.traits.every((c) => c.startsWith("geo."))),
    traits: x.traits.map((code) => ({ code, label: code })),
  }));
  return groups.length ? groups : [newGroup()];
}

/** Builder state for a saved audience: groups when the expression allows it, else Advanced. */
export function builderFromSaved(s: SavedAudience): BuilderState {
  const mode: Mode = s.entity === "business" ? "business" : s.employer_expr ? "people_at_business" : "person";
  const groups = groupsFor(s.expr);
  const employerGroups = groupsFor(s.employer_expr);
  if (groups && employerGroups) return { ...emptyBuilder(mode), groups, employerGroups };
  return { ...emptyBuilder(mode), advanced: true, rawExpr: s.expr ?? "", rawEmployerExpr: s.employer_expr ?? "" };
}

/** Replace code-only labels with the catalog's labels (one exact-code search per trait). */
export async function withLabels(groups: Group[], entity: Entity): Promise<Group[]> {
  return Promise.all(groups.map(async (g) => ({
    ...g,
    traits: await Promise.all(g.traits.map(async (t) => {
      if (t.label !== t.code) return t;
      try {
        const hit = (await api.searchTraits(entity, t.code, 5)).find((h) => h.code === t.code);
        return hit ? { code: t.code, label: hit.label } : t;
      } catch {
        return t;
      }
    })),
  })));
}

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Run an async call whenever `key` changes, keeping only the newest reply: a slow count
 * that finishes after a newer one must never overwrite it (docs/phase-plans.md, Phase 4).
 * On error the last good `data` is kept, so the screen can still show the last valid count.
 */
export function useLatest<T>(fn: () => Promise<T>, key: string) {
  const seq = useRef(0);
  const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true });
  useEffect(() => {
    const id = ++seq.current;
    setState((s) => ({ ...s, loading: true }));
    fn().then(
      (data) => id === seq.current && setState({ data, loading: false }),
      (error: Error) => id === seq.current && setState((s) => ({ ...s, error, loading: false })),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

/** "⌘" on macOS, "Ctrl" on Windows and Linux. */
export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const modKey = isMac ? "⌘" : "Ctrl+";
