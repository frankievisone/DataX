import { useEffect, useRef, useState } from "react";
import { api, type Audience, type Entity, type TraitHit } from "../api";
import type { Group } from "../lib/builder";
import { full } from "../lib/format";
import { pickTraits, resolve, type Suggestion } from "../lib/sentence";
import { rangeText } from "../lib/bands";
import { RangeSelects } from "./Quick";
import { SkelLines } from "../Loading";
import { useDebounced } from "../state";

/** What the person ticked: a row of traits (any of them), a row of places, or an exclusion. */
export interface NewRule { exclude: boolean; place: boolean; traits: TraitHit[] }

const NOTE = { sure: "", partly: "Check this one", unsure: "Not sure about this one", none: "Nothing on this drive matches" };

/** "Check these rules": the rules read from a sentence, to correct before they are added. */
export function SentencePanel({ entity, text, noun, preview, existing, adds, onAdd, onClose }: {
  entity: Entity;
  text: string;
  noun: string;
  /** The audience if these rules were added, for the live count. */
  preview: (rules: NewRule[]) => Audience;
  /** What the view already asks of this group of number traits, if anything. */
  existing?: (key: string) => string | null;
  /** How many of these would change the view (a rule already there is not added again). */
  adds: (rules: NewRule[]) => number;
  onAdd: (rules: NewRule[]) => void;
  onClose: () => void;
}) {
  const [found, setFound] = useState<Suggestion[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [on, setOn] = useState<Record<string, boolean>>({});
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let live = true;
    setFound(null);
    setProblem(null);
    resolve(api.searchTraits, entity, text, api.browseTraits).then((s) => {
      if (!live) return;
      setFound(s);
      setOn(Object.fromEntries(s.flatMap((x) => x.picks.map((p, i) => [`${x.id}.${i}`, p.use]))));
    }, (e: Error) => live && setProblem(e.message));
    head.current?.focus();
    return () => { live = false; };
  }, [entity, text]);

  const change = (id: number, patch: (s: Suggestion) => Suggestion) => setFound((f) => f && f.map((s) => (s.id === id ? patch(s) : s)));
  const rules: NewRule[] = (found ?? []).map((s) => ({
    exclude: s.exclude, place: s.place,
    traits: s.picks.filter((_, i) => on[`${s.id}.${i}`]).flatMap(pickTraits),
  })).filter((r) => r.traits.length);
  const n = adds(rules);
  const audience = JSON.stringify(preview(rules));
  const settled = useDebounced(audience, 200);
  const [count, setCount] = useState<{ key: string; n: number } | null>(null);
  useEffect(() => {
    if (!found || !n || settled !== audience) return;
    let live = true;
    api.count(JSON.parse(settled) as Audience).then((c) => live && setCount({ key: settled, n: c.count }), () => {});
    return () => { live = false; };
  }, [settled, audience, found, n]);

  return (
    <section className="sentence" aria-label="Rules from your sentence"
             onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <h3 ref={head} tabIndex={-1}>Check these rules</h3>
      <p className="sub">From “{text.trim()}”. Untick anything that is wrong, or pick a closer match.</p>
      {problem && <p className="error" role="alert">{problem}</p>}
      {!found && !problem && <SkelLines n={3} />}
      {found && (
        <ul>
          {found.map((s) => (
            <li key={s.id} className={s.exclude ? "exclude" : ""}>
              <button type="button" className="kind" title="Switch between include and leave out"
                      aria-label={`${s.picks.map((p) => p.words).join(" or ")}: ${s.exclude ? "left out" : "included"}. Switch`}
                      onClick={() => change(s.id, (x) => ({ ...x, exclude: !x.exclude }))}>
                {s.exclude ? "But not" : s.place ? "Located in" : "Must be"}
              </button>
              <div className="picks">
                {s.picks.map((p, i) => {
                  const k = `${s.id}.${i}`;
                  return (
                    <div key={k} className={`pick ${p.match}`}>
                      {i > 0 && <span className="or">or</span>}
                      {p.band ? (
                        <>
                          <input type="checkbox" checked={!!on[k]} aria-label={`Use ${p.band.ladder.title}`}
                                 onChange={(e) => setOn({ ...on, [k]: e.target.checked })} />
                          <span className="band-name">{p.band.ladder.title}</span>
                          <RangeSelects ladder={p.band.ladder} from={p.band.from} to={p.band.to}
                                        onChange={(from, to) => {
                                          change(s.id, (x) => ({ ...x, picks: x.picks.map((y, j) => (j === i ? { ...y, band: { ...y.band!, from, to, exact: true, read: null } } : y)) }));
                                          setOn({ ...on, [k]: true });
                                        }} />
                          {!s.exclude && on[k] && existing?.(p.band.ladder.key) && (
                            <span className="also">You already have a rule for {existing(p.band.ladder.key)}; both would have to match</span>
                          )}
                          {(p.band.read || !p.band.exact) && (
                            <span className="also">{[p.band.read, !p.band.exact && `closest groups on this drive: ${rangeText(p.band.ladder.bands[p.band.from].lo, p.band.ladder.bands[p.band.to].hi, p.band.ladder.money)}`].filter(Boolean).join("; ")}</span>
                          )}
                        </>
                      ) : p.options.length ? (
                        <>
                          <input type="checkbox" checked={!!on[k]} aria-label={`Use ${p.options[p.chosen].label}`}
                                 onChange={(e) => setOn({ ...on, [k]: e.target.checked })} />
                          {p.options.length > 1 ? (
                            <select aria-label={`Match for “${p.words}”`} value={p.chosen}
                                    onChange={(e) => {
                                      const chosen = Number(e.target.value);
                                      change(s.id, (x) => ({ ...x, picks: x.picks.map((y, j) => (j === i ? { ...y, chosen, match: "sure", missing: [], also: 0 } : y)) }));
                                      setOn({ ...on, [k]: true });
                                    }}>
                              {p.options.map((o, j) => <option key={o.code} value={j}>{o.label} ({full(o.size)})</option>)}
                            </select>
                          ) : <span className="only">{p.options[0].label} <span className="muted">({full(p.options[0].size)})</span></span>}
                        </>
                      ) : <span className="only">“{p.words}”</span>}
                      {(NOTE[p.match] || p.missing.length > 0) && (
                        <span className="why">
                          {p.missing.length > 0 ? `Doesn't cover “${p.missing.join(" ")}”` : NOTE[p.match]}
                        </span>
                      )}
                      {p.also > 0 && <span className="also">{p.also} more fit{p.also === 1 ? "s" : ""}: see the list</span>}
                      {p.options[p.chosen]?.availability_note && <span className="why note">{p.options[p.chosen].availability_note}</span>}
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="sentence-foot">
        <button type="button" className="primary" disabled={!n} onClick={() => onAdd(rules)}>{n ? `Add ${n} rule${n === 1 ? "" : "s"}` : rules.length ? "Already in your view" : "Add rules"}</button>
        <button type="button" onClick={onClose}>Cancel</button>
        <span className="sentence-count" role="status">{n > 0 && count?.key === audience ? `${full(count.n)} ${noun} would match` : ""}</span>
      </div>
    </section>
  );
}

/** How many would match for each of several audiences, asked one at a time (newest request
 *  wins) and remembered while the drive's lists stay the same. */
export function useCounts(audiences: (Audience | null)[], version = 0): (number | null)[] {
  const keys = audiences.map((a) => (a ? JSON.stringify(a) : ""));
  const all = useDebounced(keys.join("\n") + `\n${version}`, 250);
  const cache = useRef(new Map<string, number>());
  const [, tick] = useState(0);
  const seen = useRef(version);
  if (seen.current !== version) { seen.current = version; cache.current.clear(); }
  useEffect(() => {
    let live = true;
    (async () => {
      for (const k of all.split("\n").slice(0, -1)) {
        if (!live) return;
        if (!k || cache.current.has(k)) continue;
        try {
          const c = await api.count(JSON.parse(k) as Audience);
          if (!live) return;
          cache.current.set(k, c.count);
          tick((x) => x + 1);
        } catch {
          return; // the main count shows the problem
        }
      }
    })();
    return () => { live = false; };
  }, [all]);
  return keys.map((k) => (k ? cache.current.get(k) ?? null : null));
}

/** What one rule does, from the counts with and without it. */
export function effectText(g: Group, now: number | null, without: number | null, noun: string): string {
  if (now === null || without === null) return "Counting…";
  const d = without - now;
  if (d <= 0) return g.exclude ? "Takes nobody out: no other match has this" : "Changes nothing: every match already fits it";
  return g.exclude ? `Takes out ${full(d)} ${noun}` : `Without it: ${full(without)} ${noun} (+${full(d)})`;
}
