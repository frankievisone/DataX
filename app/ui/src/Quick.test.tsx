// Session fifteen: one-click filters, range chips, and number ranges in sentences.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { mockApi } from "./api/mock";
import { resolve } from "./lib/sentence";
import { quickFields, setFilter } from "./screens/Quick";
import { newGroup } from "./state";
import type { Entity, TraitHit } from "./api";

const slow = { timeout: 4000 };
async function unlock() {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}
const count = async (expr: string, entity: Entity = "person") => (await mockApi.count({ entity, employer_expr: null, expr })).count;
const live = (n: number) => waitFor(() => expect(screen.getByRole("region", { name: "Live count" })).toHaveTextContent(`${n.toLocaleString("en-US")} people`), slow);
const rules = () => screen.queryAllByRole("button", { name: /^Remove rule:/ });
const any = (...v: string[]) => "(" + v.map((x) => `demographic.age=${x}`).join(" OR ") + ")";
const set = (name: string, text: string) => { const s = screen.getByLabelText(name) as HTMLSelectElement; fireEvent.change(s, { target: { value: [...s.options].find((o) => o.text === text)!.value } }); };

test("age filter: From and To, a live count, one chip, then changed from the chip", async () => {
  await unlock();
  const bar = screen.getByRole("group", { name: "Filter by" });
  fireEvent.click(await within(bar).findByRole("button", { name: "Age" }, slow));
  await screen.findByLabelText("Age: from", {}, slow);
  expect(screen.getByRole("button", { name: "Add rule" })).toBeDisabled(); // the whole range is no filter
  set("Age: from", "35");
  set("Age: to", "54");
  const n = await count(any("35-39", "40-44", "45-49", "50-54"));
  await screen.findByText((_, e) => e?.className === "filter-count" && e.textContent === `${n.toLocaleString("en-US")} people would match`, {}, slow);
  fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
  const chip = await screen.findByRole("button", { name: "Change Age: 35 to 54" }, slow);
  await live(n);
  expect(rules()).toHaveLength(1);
  // Changing it from the chip edits the same rule.
  fireEvent.click(chip);
  await screen.findByLabelText("Age: from", {}, slow);
  expect((screen.getByLabelText("Age: from") as HTMLSelectElement).selectedOptions[0].text).toBe("35");
  set("Age: from", "50");
  set("Age: to", "No maximum");
  fireEvent.click(screen.getByRole("button", { name: "Update rule" }));
  await screen.findByRole("button", { name: "Change Age: 50 and over" }, slow);
  await live(await count(any("50-54", "55-59", "60-64", "65-69", "70-74", "75-79", "80-84", "85+")));
  // Removing the chip removes every group in it.
  fireEvent.click(screen.getByRole("button", { name: "Remove Age: 50 and over" }));
  await waitFor(() => expect(rules()).toHaveLength(0), slow);
});

test("a list filter ticks values; the same button edits its rule; Escape closes", async () => {
  await unlock();
  const open = async () => fireEvent.click(await screen.findByRole("button", { name: /^Gender/ }, slow));
  await open();
  fireEvent.click(await screen.findByRole("checkbox", { name: /^Female/ }, slow));
  fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
  await live(await count("demographic.gender=Female"));
  await open();
  expect(await screen.findByRole("checkbox", { name: /^Female/ }, slow)).toBeChecked();
  fireEvent.keyDown(screen.getByRole("checkbox", { name: /^Female/ }), { key: "Escape" });
  expect(screen.queryByRole("checkbox", { name: /^Female/ })).toBeNull();
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }, slow));
  await waitFor(() => expect(rules()).toHaveLength(0), slow);
});

test("a range in a sentence is shown as From and To, can be moved, and counts like the core", async () => {
  await unlock();
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: "women 35 to 50 in Ohio" } });
  await screen.findByRole("option", { name: /Build rules from this sentence/ }, slow);
  fireEvent.keyDown(box, { key: "Enter" });
  const panel = await screen.findByRole("region", { name: "Rules from your sentence" }, slow);
  await within(panel).findByRole("button", { name: "Add 3 rules" }, slow);
  expect(panel).toHaveTextContent("Age");
  set("Age: to", "54");
  const n = await count(`demographic.gender=Female AND geo.state=OH AND ${any("35-39", "40-44", "45-49", "50-54")}`);
  await waitFor(() => expect(panel).toHaveTextContent(`${n} people would match`), slow);
  fireEvent.click(within(panel).getByRole("button", { name: "Add 3 rules" }));
  await live(n);
  expect(screen.getByRole("button", { name: "Change Age: 35 to 54" })).toBeInTheDocument();
});

test("a second age range says the view already has one", async () => {
  await unlock();
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  const ask = async (t: string) => { fireEvent.change(box, { target: { value: t } }); await screen.findByRole("option", { name: /Set this range/ }, slow); fireEvent.keyDown(box, { key: "Enter" }); return screen.findByRole("button", { name: "Add 1 rule" }, slow); };
  fireEvent.click(await ask("ages 35 to 44"));
  await screen.findByRole("button", { name: "Change Age: 35 to 44" }, slow);
  await ask("seniors");
  expect(screen.getByRole("region", { name: "Rules from your sentence" })).toHaveTextContent("You already have a rule for Age: 35 to 44");
});

test("a range by itself is offered too", async () => {
  await unlock();
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: "income over $100k" } });
  await screen.findByRole("option", { name: /Set this range/ }, slow);
  fireEvent.keyDown(box, { key: "Enter" });
  fireEvent.click(await screen.findByRole("button", { name: "Add 1 rule" }, slow));
  await screen.findByRole("button", { name: "Change Household income: $100K and over" }, slow);
});

test("All filters: every category is open at once, each group is a filter, and one can be left out", async () => {
  await unlock();
  const all = (await count("geo.state=OH OR NOT geo.state=OH"));
  await live(all);
  fireEvent.click(screen.getByRole("button", { name: "All filters" }));
  const region = await screen.findByRole("region", { name: "All categories" }, slow);
  await within(region).findByRole("heading", { name: "All filters" }, slow);
  const cats = await mockApi.traitCategories("person");
  const buttons = () => within(region).queryAllByRole("button").filter((b) => b.classList.contains("quick-btn"));
  expect(buttons()).toHaveLength(cats.reduce((n, c) => n + c.names.length, 0)); // nothing is hidden
  fireEvent.click(within(region).getByRole("button", { name: "Collapse all" }));
  expect(buttons()).toHaveLength(0);
  fireEvent.click(within(region).getByRole("button", { name: "Expand all" }));
  fireEvent.change(within(region).getByLabelText("Find a filter"), { target: { value: "net worth" } });
  expect(buttons()).toHaveLength(1);
  fireEvent.click(buttons()[0]);
  await screen.findByLabelText("Net worth: from", {}, slow);
  set("Net worth: from", "$500K");
  fireEvent.click(screen.getByRole("button", { name: "Leave these out" }));
  await live(await count('NOT ("household.net_worth=$500,000 - $999,999" OR "household.net_worth=$1,000,000+")'));
  expect(document.querySelector(".rule.exclude")).toHaveTextContent("Net worth: $500K and over");
  expect(buttons()[0]).toHaveClass("set");
});

test("Insight breaks a view down by any category, with the core's counts", async () => {
  await unlock();
  fireEvent.click(await screen.findByRole("button", { name: /^Gender/ }, slow));
  fireEvent.click(await screen.findByRole("checkbox", { name: /^Female/ }, slow));
  fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
  await live(await count("demographic.gender=Female"));
  fireEvent.click(screen.getByRole("tab", { name: "Insight" }));
  const box = await screen.findByLabelText("Break down by", {}, slow);
  fireEvent.click(screen.getByLabelText("Table view"));
  fireEvent.change(box, { target: { value: "location.area_type" } });
  const part = await screen.findByRole("region", { name: "Area type" }, slow);
  const rows = within(part).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell").map((c) => c.textContent));
  expect(rows).toHaveLength(3);
  for (const r of rows) {
    expect(r[1]).toBe((await count(`demographic.gender=Female AND location.area_type=${r[0]}`)).toLocaleString("en-US"));
    expect(r[3]).toBe((await count(`location.area_type=${r[0]}`)).toLocaleString("en-US"));
  }
});

test("location opens from the filter row", async () => {
  await unlock();
  fireEvent.click(within(screen.getByRole("group", { name: "Filter by" })).getByRole("button", { name: "Location" }));
  expect(await screen.findByLabelText("Filter places", {}, slow)).toBeInTheDocument();
});

const read = async (text: string, entity: Entity = "person") => {
  mockApi.unlock && await mockApi.unlock("mock", "demo").catch(() => {});
  return (await resolve(mockApi.searchTraits, entity, text, mockApi.browseTraits)).map((s) => s.picks.map((p) =>
    `${s.exclude ? "-" : ""}${p.band ? `${p.band.ladder.title} ${p.band.ladder.bands[p.band.from].lo}..${p.band.ladder.bands[p.band.to].hi}` : p.options[0]?.label ?? "?"}${p.use ? "" : " (off)"}`).join(" | "));
};
test.each([
  ["women over 65", ["Gender: Female", "Age 65..999"]],
  ["women 25 to 34 or 45 to 54", ["Gender: Female", "Age 25..34 | Age 45..54"]],
  ["homeowners but not under 30", ["Homeowner", "-Age 21..29"]],
  ["not women over 65", ["-Age 65..999 (off)"]], // never "leave out all women"
  ["income over 100k and under 250k", ["Household income 100000..249999"]],
  ["seniors", ["Age 65..999"]],
  ["phone last seen since 2025", ["Phone last seen 2025..2026"]],
  ["net worth over $1 million", ["Net worth 1000000..999"]],
  ["credit score 700 to 799", ["Credit rating 700..799"]],
])("read: %s", async (text, want) => {
  expect((await read(text)).map((x) => x.replace(/Infinity/g, "999"))).toEqual(want);
});

const t = (code: string): TraitHit => ({ code, label: code, domain: "d", size: 1, availability_note: null, score: 0 });
test("setting a filter changes only its own rule", () => {
  const golf = { ...newGroup(), traits: [t("x.golf")] };
  let g = setFilter([golf], "d.age", [t("d.age=1"), t("d.age=2")]);
  expect(g.map((x) => x.traits.map((c) => c.code))).toEqual([["x.golf"], ["d.age=1", "d.age=2"]]);
  g = setFilter(g, "d.age", [t("d.age=3")]);
  expect(g.map((x) => x.traits.map((c) => c.code))).toEqual([["x.golf"], ["d.age=3"]]);
  // In a mixed rule (from its chip), the other alternatives stay where they were.
  const mixed = { ...newGroup(true), traits: [t("x.a"), t("d.age=1"), t("x.b")] };
  expect(setFilter([mixed], "d.age", [t("d.age=9")], mixed.id)[0]).toMatchObject({ exclude: true, traits: [{ code: "x.a" }, { code: "d.age=9" }, { code: "x.b" }] });
  // An exclusion is never taken for the filter's rule.
  expect(setFilter([{ ...newGroup(true), traits: [t("d.age=1")] }], "d.age", [t("d.age=2")])).toHaveLength(2);
  expect(setFilter(g, "d.age", [])).toHaveLength(1);
});

test("the drive decides which filters exist", () => {
  const cat = (domain: string, ...names: [string, number][]) => ({ domain, traits: 1, names: names.map(([name, traits]) => ({ name, traits })) });
  expect(quickFields("person", [cat("demographic", ["age", 15], ["gender", 2], ["marital_status", 4]), cat("financial", ["individual_income_range", 9], ["owns_credit_card", 1])]))
    .toEqual([{ key: "demographic.age", title: "Age" }, { key: "demographic.gender", title: "Gender" }, { key: "financial.individual_income_range", title: "Income" }, { key: "demographic.marital_status", title: "Marital status" }]);
  expect(quickFields("business", [cat("about", ["employees", 5], ["revenue_range", 1])])).toEqual([{ key: "about.employees", title: "Employees" }]);
  expect(quickFields("person", [])).toEqual([]);
});
