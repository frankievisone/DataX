// Session fourteen: rules from a whole sentence, how many a suggestion leaves, what each rule does.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { mockApi } from "./api/mock";
import type { TraitHit } from "./api";
import { covered, isSentence, phrases, resolve } from "./lib/sentence";
import { effectText } from "./screens/Sentence";
import { withRules } from "./screens/Builder";
import { newGroup } from "./state";

const slow = { timeout: 4000 };
const short = (t: string) => phrases(t).map((p) => `${p.exclude ? "-" : "+"}${p.place ? "@" : ""}${p.any.join("|")}`);

test.each([
  // The place ends at the state name; the rest is another rule.
  ["homeowners in Ohio interested in solar", ["+homeowners", "+@Ohio", "+interested in solar"]],
  ["dog owners with children but not renters", ["+dog owners", "+children", "-renters"]],
  ["homeowners in Ohio or Texas", ["+homeowners", "+@Ohio|Texas"]],
  ["homeowners in Ohio or New York interested in solar", ["+homeowners", "+@Ohio|New York", "+interested in solar"]],
  ["homeowners in Ohio and Texas", ["+homeowners", "+@Ohio", "+@Texas"]],
  ["Find me people who are renters and like fishing or hunting", ["+renters", "+like fishing|hunting"]],
  ["people in OH who aren't renters", ["+@OH", "-renters"]],
  ["fishing, dog owners, not renters or homeowners", ["+fishing", "+dog owners", "-renters|homeowners"]],
  ["homeowners in West Virginia", ["+homeowners", "+@West Virginia"]],
  ["renters in 44113", ["+renters", "+@44113"]],
  ["people interested in buying a home in Georgia", ["+interested in buying a home", "+@Georgia"]],
  ["income between 100k and 150k", ["+income 100k to 150k"]],
  ["over 35 and under 60", ["+over 35", "+under 60"]],
  ["women 65 and older in Ohio", ["+women 65+", "+@Ohio"]],
  ["30 or younger", ["+up to 30"]],
  ["income over $100,000, renters", ["+income over $100000", "+renters"]],
  ["golfers, or runners, in Ohio", ["+golfers|runners", "+@Ohio"]],
  ["children in household", ["+children in household"]],
  ["interested in solar", ["+interested in solar"]],
  ["", []],
  ["not", []],
  ["and or but in", null],
])("phrases: %s", (text, want) => {
  if (want === null) expect(() => phrases(text)).not.toThrow();
  else expect(short(text)).toEqual(want);
});

test("one trait is not a sentence", () => {
  for (const t of ["homeowners", "interested in solar", "children in household", "job level director"]) expect(isSentence(t)).toBe(false);
  expect(isSentence("renters in ohio")).toBe(true);
});

test("words no trait covers are reported", () => {
  expect(covered("young homeowners", "Homeowner")).toMatchObject({ missing: ["young"], hits: 1, head: true });
  expect(covered("high income", "High School")).toMatchObject({ missing: ["income"], head: false });
  expect(covered("anglers", "Fishing enthusiast")).toMatchObject({ missing: [], hits: 1 });
  expect(covered("fishng", "Fishing enthusiast").hits).toBe(1);
  expect(covered("purple zebras", "Homeowner").hits).toBe(0);
});

const hit = (code: string, label: string): TraitHit => ({ code, label, domain: code.split(".")[0], size: 10, availability_note: null, score: 1 });

test("a trait whose own name has 'and' stays one rule; a county with its state stays one place", async () => {
  const all = [hit("i.crafts", "Arts and crafts"), hit("i.dogs", "Dog owner"), hit("geo.state=OH", "State: OH"),
               hit("geo.county=OH:Cuyahoga", "County: OH:Cuyahoga"), hit("geo.county=TX:Cuyahoga", "County: TX:Cuyahoga")];
  const search = async (_e: unknown, q: string, _n?: number, geo = true) => all.filter((t) => t.code === q
    || ((geo || !t.code.startsWith("geo.")) && q.toLowerCase().split(" ").some((w) => w.length > 2 && t.label.toLowerCase().includes(w))));
  const got = await resolve(search, "person", "arts and crafts and dog lovers in Cuyahoga County, Ohio");
  expect(got.map((s) => s.picks.map((p) => p.options[p.chosen]?.code))).toEqual([["i.crafts"], ["i.dogs"], ["geo.county=OH:Cuyahoga"]]);
});

test("a guess is not trusted: nothing that matches no word is ticked", async () => {
  const search = async () => [hit("i.x", "Luxury cruises")]; // the search model always has a nearest trait
  const [s] = await resolve(search, "person", "purple zebras");
  expect(s.picks[0].match).toBe("unsure");
});

test("the opposite is never picked for you", async () => {
  const all = [hit("h.no", "No children in household"), hit("h.yes", "Children in household"), hit("h.own", "Homeowner")];
  const search = async (_e: unknown, q: string) => all.filter((t) => (/home/.test(q) ? t.code === "h.own" : t.code !== "h.own"));
  const first = async (t: string) => { const p = (await resolve(search, "person", t))[0].picks[0]; return [p.options[0].code, p.use]; };
  expect(await first("children")).toEqual(["h.yes", true]);
  expect(await first("no children")).toEqual(["h.no", true]);
  expect(await first("buying a home")).toEqual(["h.own", false]); // wanting one is not owning one
  expect(await first("married homeowners")).toEqual(["h.own", true]);
  expect(await first("not married homeowners")).toEqual(["h.own", false]); // would leave out every homeowner
});

test("a county the drive doesn't have is not quietly widened to its state; a city is found by name", async () => {
  const all = [hit("geo.state=OH", "State: OH"), hit("geo.dma=602", "DMA: Chicago, IL"), hit("h.own", "Homeowner")];
  const search = async (_e: unknown, q: string, _n?: number, geo = true) => all.filter((t) => t.code === q || (geo && /chicago/i.test(q) && t.code === "geo.dma=602") || (/home/.test(q) && t.code === "h.own"));
  const [, p] = await resolve(search, "person", "homeowners in Nowhere County, Ohio");
  expect(p.picks.map((x) => [x.match, x.use])).toEqual([["none", false], ["unsure", false]]);
  const got = await resolve(search, "person", "homeowners in Chicago");
  expect(got.map((s) => [s.place, s.picks[0].options[0].code])).toEqual([[false, "h.own"], [true, "geo.dma=602"]]);
});

test("new rules join the location row, use the empty row and never repeat a trait", () => {
  const a = hit("a", "A"), b = hit("b", "B"), oh = hit("geo.state=OH", "Ohio"), tx = hit("geo.state=TX", "Texas");
  let g = withRules([newGroup()], [{ exclude: false, place: true, traits: [oh] }, { exclude: false, place: false, traits: [a, b, a] }, { exclude: true, place: false, traits: [b] }]);
  expect(g.map((x) => x.traits.map((t) => t.code))).toEqual([["geo.state=OH"], ["a", "b"], ["b"]]);
  const one = withRules([newGroup()], [{ exclude: false, place: false, traits: [a] }]);
  expect(withRules(one, [{ exclude: false, place: false, traits: [a] }])).toBe(one); // already a rule
  // "a or b" when a is a rule: both stay, so it doesn't become "must be b".
  expect(withRules(one, [{ exclude: false, place: false, traits: [a, b] }])[1].traits).toHaveLength(2);
  g = withRules(g, [{ exclude: false, place: true, traits: [tx] }, { exclude: true, place: true, traits: [hit("geo.zip5=1", "Z")] }]);
  expect(g[0].traits).toHaveLength(2);
  expect(g[3]).toMatchObject({ exclude: true, location: false });
});

test("what a rule does, in words", () => {
  const g = newGroup(), x = newGroup(true);
  expect(effectText(g, 10, 1210, "people")).toBe("Without it: 1,210 people (+1,200)");
  expect(effectText(x, 10, 15, "people")).toBe("Takes out 5 people");
  expect(effectText(g, 10, 10, "people")).toMatch(/Changes nothing/);
  expect(effectText(g, 10, null, "people")).toBe("Counting…");
});

async function unlock() {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}
const box = () => screen.getByPlaceholderText(/Describe who you're looking for/) as HTMLInputElement;
const rules = () => screen.queryAllByRole("button", { name: /^Remove rule:/ });
async function describeIt(text: string) {
  fireEvent.change(box(), { target: { value: text } });
  await screen.findByRole("option", { name: /Build rules from this sentence/ }, slow);
  fireEvent.keyDown(box(), { key: "Enter" });
  return screen.findByRole("region", { name: "Rules from your sentence" }, slow);
}

test("a sentence becomes rules, checked first, with a count that matches the core's", async () => {
  await unlock();
  const panel = await describeIt("homeowners in Ohio interested in solar but not dog owners");
  const add = await within(panel).findByRole("button", { name: "Add 4 rules" }, slow);
  expect(rules()).toHaveLength(0); // nothing is added before the person says so
  const want = (await mockApi.count({ entity: "person", employer_expr: null,
    expr: '"household.is_home_owner=true" AND "geo.state=OH" AND "intent.Home>Solar Energy" AND NOT "affinity.Pets>Dog Owners"' })).count;
  await waitFor(() => expect(panel).toHaveTextContent(`${want.toLocaleString("en-US")} people would match`), slow);
  fireEvent.click(add);
  await waitFor(() => expect(rules()).toHaveLength(4), slow);
  expect(screen.queryByRole("region", { name: "Rules from your sentence" })).toBeNull();
  expect(screen.getByRole("button", { name: "Remove rule: But not" })).toBeInTheDocument();
});

test("in the panel: untick, switch to leave out, cancel", async () => {
  await unlock();
  let panel = await describeIt("homeowners in Ohio with children");
  await within(panel).findByRole("button", { name: "Add 3 rules" }, slow);
  fireEvent.click(within(panel).getByRole("checkbox", { name: /Use State: OH/ }));
  fireEvent.click(within(panel).getByRole("button", { name: /^children: included/ }));
  fireEvent.click(within(panel).getByRole("button", { name: "Add 2 rules" }));
  await waitFor(() => expect(rules()).toHaveLength(2), slow);
  expect(screen.getByRole("button", { name: "Remove rule: But not" })).toBeInTheDocument();
  panel = await describeIt("renters in Texas");
  fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
  expect(rules()).toHaveLength(2);
});

test("suggestions say how many are left, and rules say what they do", async () => {
  await unlock();
  const panel = await describeIt("homeowners in Ohio");
  fireEvent.click(await within(panel).findByRole("button", { name: "Add 2 rules" }, slow));
  await waitFor(() => expect(rules()).toHaveLength(2), slow);
  fireEvent.click(await screen.findByRole("button", { name: "Rule impact" }, slow));
  await waitFor(() => expect(screen.getAllByText(/^Without it: /)).toHaveLength(2), slow);
  fireEvent.change(box(), { target: { value: "fishing" } });
  const left = (await mockApi.count({ entity: "person", employer_expr: null,
    expr: '"household.is_home_owner=true" AND "geo.state=OH" AND "affinity.Outdoors>Fishing"' })).count;
  await waitFor(() => expect(screen.getByRole("listbox")).toHaveTextContent(`With Fishing enthusiast added: ${left} people`), slow);
});
