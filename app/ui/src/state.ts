// Audience builder state and the hooks screens share.
import { useEffect, useRef, useState } from "react";
import type { Audience } from "./api";
import { compileGroups, type Group } from "./lib/builder";

export type Mode = "person" | "business" | "people_at_business";

export interface BuilderState {
  mode: Mode;
  /** Groups for the main entity (people, or businesses in business mode). */
  groups: Group[];
  /** People at businesses: groups describing the employer. */
  employerGroups: Group[];
  /** Advanced mode: raw expressions override the groups when set. */
  rawExpr: string | null;
  rawEmployerExpr: string | null;
}

let nextId = 1;
export const newGroup = (exclude = false): Group => ({ id: `g${nextId++}`, traits: [], exclude });

export const emptyBuilder = (mode: Mode = "person"): BuilderState => ({
  mode,
  groups: [newGroup()],
  employerGroups: [newGroup()],
  rawExpr: null,
  rawEmployerExpr: null,
});

export function toAudience(b: BuilderState): Audience {
  const expr = b.rawExpr ?? compileGroups(b.groups);
  if (b.mode === "business") return { entity: "business", expr, employer_expr: null };
  if (b.mode === "people_at_business")
    return { entity: "person", expr, employer_expr: b.rawEmployerExpr ?? compileGroups(b.employerGroups) };
  return { entity: "person", expr, employer_expr: null };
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
