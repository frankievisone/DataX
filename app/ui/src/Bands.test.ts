import { cover, ladder, numberPhrase, parseBand, rangeText, runs } from "./lib/bands";
import type { TraitHit } from "./api";

const INF = Infinity;
test.each([
  ["35-39", [35, 39]], ["35 to 39", [35, 39]], ["85+", [85, INF]], ["85 and over", [85, INF]], ["$75,000 - $99,999", [75000, 99999]],
  ["50-75K", [50000, 75000]], ["$100K–$150K", [100000, 150000]], ["Under $25,000", [0, 25000]], ["Less than 10", [0, 10]], ["$1M+", [1e6, INF]],
  ["B: $15,000 to $24,999", [15000, 24999]], ["1,001-5,000", [1001, 5000]], ["11-50 employees", [11, 50]], ["$1M to $10M", [1e6, 1e7]], ["10,001+", [10001, INF]],
  ["75k_to_100k", [75000, 100000]], ["42", [42, 42]], ["-5 to -1", [-5, -1]], ["-3-0", null], ["10% to 20%", [10, 20]], ["2024", [2024, 2024]], ["250000 or more", [250000, INF]],
  ["Unknown", null], ["Bachelor's Degree", null], ["Series B+", null], ["2 kids", null], ["39-35", null], ["", null],
])("a band's numbers: %s", (text, want) => expect(parseBand(text as string)).toEqual(want));

test.each([
  ["ages 35 to 50", "age", 35, 50, ""], ["aged 35-50", "age", 35, 50, ""], ["35 to 50 year olds", "age", 35, 50, ""], ["women over 65", "age", 65, INF, "women"],
  ["men 35-44", "age", 35, 44, "men"], ["65+", "age", 65, INF, ""], ["65 and older", "age", 65, INF, ""], ["under 30", "age", 0, 29, ""], ["30 or younger", "age", 0, 30, ""],
  ["women in their 40s", "age", 40, 49, "women"], ["late 20s", "age", 27, 29, ""], ["35 year old women", "age", 35, 35, "women"],
  ["income over 100k", "income", 100000, INF, ""], ["income over $100,000", "income", 100000, INF, ""], ["household income $75k-$150k", "income", 75000, 150000, ""],
  ["earning 50 to 75k", "income", 50000, 75000, ""], ["making more than $250k a year", "income", 250000, INF, ""], ["homeowners making over 100k", "income", 100000, INF, "homeowners"],
  ["phone last seen since 2025", null, 2025, INF, "phone last seen"], ["last seen after 2023", null, 2024, INF, "last seen"], ["last seen before 2024", null, 0, 2023, "last seen"],
  ["high income", "income", 150000, INF, ""], ["college graduates with high income", "income", 150000, INF, "college graduates"], ["six-figure income", "income", 100000, INF, ""], ["millionaires", "worth", 1e6, INF, ""], ["good credit", "credit", 700, INF, ""],
  ["net worth over $1 million", "worth", 1e6, INF, ""], ["home value 500k+", "home", 500000, INF, ""], ["homes worth over 500k", "home", 500000, INF, ""], ["credit score above 700", "credit", 700, INF, ""],
])("people: %s", (text, topic, lo, hi, rest) => expect(numberPhrase(text, "person", 2026)).toMatchObject({ topic, lo, hi, rest }));

test.each([
  ["50+ employees", "employees", 50, INF, ""], ["more than 200 employees", "employees", 200, INF, ""], ["10 to 49 staff", "employees", 10, 49, ""],
  ["revenue over $10M", "revenue", 1e7, INF, ""], ["$1m-$5m in sales", "revenue", 1e6, 5e6, ""], ["small businesses", "employees", 1, 49, ""],
  ["large construction companies", "employees", 1000, INF, "construction companies"], ["mid-size software companies", "employees", 50, 999, "software companies"],
  ["AWS users with 50+ employees", "employees", 50, INF, "AWS users"],
  ["restaurants with 50+ employees", "employees", 50, INF, "restaurants"],
])("businesses: %s", (text, topic, lo, hi, rest) => expect(numberPhrase(text, "business", 2026)).toMatchObject({ topic, lo, hi, rest }));

test("words for ages are read, and say how", () => {
  expect(numberPhrase("millennials", "person", 2026)).toMatchObject({ topic: "age", lo: 30, hi: 45, read: "“millennials” read as ages 30 to 45" });
  expect(numberPhrase("baby boomers", "person", 2026)).toMatchObject({ lo: 62, hi: 80 });
  expect(numberPhrase("gen z", "person", 2026)).toMatchObject({ lo: 18, hi: 29 });
  expect(numberPhrase("female seniors", "person", 2026)).toMatchObject({ lo: 65, rest: "female" });
});

test("words without a range are left alone", () => {
  for (const t of ["homeowners", "44113", "homeowners in 44113", "24 hour fitness", "microsoft 365", "seniority", "old cars", "3 bedroom house", "top 10 restaurants", "big data", "small dogs", "large format printing", ""]) {
    expect([t, numberPhrase(t, "person", 2026)]).toEqual([t, null]);
    if (t !== "seniors") expect(numberPhrase(t, "business", 2026)).toBeNull();
  }
});

const t = (code: string, label: string): TraitHit => ({ code, label, domain: "d", size: 1, availability_note: null, score: 0 });
const ages = ladder(["18-20", "21-24", "25-29", "30-34", "35-39", "40-44", "45-49", "50-54", "85+"].reverse().map((v) => t(`demographic.age=${v}`, `Age: ${v.replace("-", " to ").replace("+", " and over")}`)))!;
const pay = ladder(["Under $50K", "$50K-$75K", "$75K-$100K", "$100K-$150K", "$150K+", "Unknown"].map((v) => t(`financial.income_range=${v}`, `Income range: ${v}`)))!;

test("a ladder is in order, and only a group of numbers is one", () => {
  expect(ages.bands[0].trait.code).toBe("demographic.age=18-20");
  expect(ages).toMatchObject({ key: "demographic.age", title: "Age", money: false });
  expect(pay).toMatchObject({ title: "Income range", money: true });
  expect(pay.bands).toHaveLength(5);
  expect(ladder([t("e.level=High School", "High School"), t("e.level=Graduate", "Graduate")])).toBeNull();
  expect(ladder([t("i.Solar", "Solar"), t("i.Golf", "Golf")])).toBeNull();
});

const named = (l: typeof ages, lo: number, hi: number) => { const c = cover(l, lo, hi); return c && [l.bands[c.from].trait.code.split("=")[1], l.bands[c.to].trait.code.split("=")[1], c.exact]; };
test("a range takes the closest bands, and says when that isn’t exact", () => {
  expect(named(ages, 35, 49)).toEqual(["35-39", "45-49", true]);
  expect(named(ages, 35, 50)).toEqual(["35-39", "45-49", true]); // one year short, not four over
  expect(named(ages, 35, 52)).toEqual(["35-39", "50-54", false]);
  expect(named(ages, 50, 50)).toEqual(["50-54", "50-54", false]);
  expect(named(ages, 0, 29)).toEqual(["18-20", "25-29", true]);
  expect(named(ages, 85, INF)).toEqual(["85+", "85+", true]);
  expect(named(ages, 60, 70)).toBeNull(); // no such people on this drive
  expect(named(pay, 100000, INF)).toEqual(["$100K-$150K", "$150K+", true]); // not $75K-$100K
  expect(named(pay, 75000, 150000)).toEqual(["$75K-$100K", "$100K-$150K", true]);
  expect(named(pay, 120000, INF)).toEqual(["$100K-$150K", "$150K+", false]);
  expect(named(pay, 0, 75000 - 0.001)).toEqual(["Under $50K", "$50K-$75K", true]);
});

test("neighbouring groups show as one chip and keep every trait", () => {
  const pick = (...v: string[]) => ages.bands.filter((b) => v.includes(b.trait.code.split("=")[1])).map((b) => b.trait);
  const got = runs([...pick("35-39", "40-44", "45-49"), t("x.golf", "Golf"), ...pick("85+", "21-24")]);
  expect(got.map((r) => r.label)).toEqual(["Age: 21 to 24", "Age: 35 to 49", "Age: 85 and over", "Golf"]);
  expect(got.flatMap((r) => r.traits)).toHaveLength(6);
  expect(runs(pay.bands.slice(2).map((b) => b.trait))[0].label).toBe("Income range: $75K and over");
  expect(runs(pay.bands.slice(0, 2).map((b) => b.trait))[0].label).toBe("Income range: up to $75K");
  expect(rangeText(2024, 2026, false)).toBe("2024 to 2026"); // years have no comma
  expect(rangeText(1000, 4999, false)).toBe("1,000 to 4,999");
});
