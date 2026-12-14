import { foldValues, indexOf, pctText, TOP_VALUES } from "../screens/Insight";

test("long breakdowns fold into Other, keeping Unknown last and totals whole", () => {
  const values = Array.from({ length: 12 }, (_, i) => ({ value: `S${i}`, count: 12 - i, everyone: 100 }));
  values.push({ value: "Unknown", count: 2, everyone: 50 });
  const count = values.reduce((n, v) => n + v.count, 0);
  const everyone = 2000; // states with no one in the audience are not listed
  const out = foldValues({ dimension: "state", label: "State", values }, count, everyone);
  expect(out).toHaveLength(TOP_VALUES + 2);
  expect(out[TOP_VALUES].value).toBe("Other (4)");
  expect(out[TOP_VALUES].count).toBe(4 + 3 + 2 + 1);
  expect(out[TOP_VALUES].everyone).toBe(everyone - TOP_VALUES * 100 - 50);
  expect(out.at(-1)!.value).toBe("Unknown");
  expect(out.reduce((n, v) => n + v.count, 0)).toBe(count);
  const short = values.slice(0, 9);
  expect(foldValues({ dimension: "x", label: "X", values: short }, 0, 0)).toBe(short);
});

test("percent and index text", () => {
  expect(pctText(1, 3)).toBe("33%");
  expect(pctText(1, 30)).toBe("3.3%");
  expect(pctText(1, 5000)).toBe("<0.1%");
  expect(pctText(0, 0)).toBe("0%");
  expect(indexOf(20, 100, 100, 1000)).toBe(200);
  expect(indexOf(1, 0, 1, 1)).toBeNull();
});
