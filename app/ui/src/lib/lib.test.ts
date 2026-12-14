import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compileGroups, describeGroups, quote } from "./builder";
import { compact, maskEmail, maskPhone } from "./format";

// Tests run from app/ui; the shared cases live in the repo's tests/golden folder.
const casesPath = resolve(process.cwd(), "../../tests/golden/ui_cases.json");
const cases = JSON.parse(readFileSync(casesPath, "utf8")) as {
  builder: { groups: { traits: string[]; exclude?: boolean }[]; expr: string | null }[];
  masks: { email: [string, string][]; phone: [string, string][] };
};

describe("builder matches the Python reference", () => {
  for (const c of cases.builder) {
    it(JSON.stringify(c.groups).slice(0, 80), () => {
      expect(compileGroups(c.groups)).toBe(c.expr);
    });
  }
  it("quotes keywords and odd characters", () => {
    expect(quote("AND")).toBe('"AND"');
    expect(quote("geo.state=OH")).toBe("geo.state=OH");
  });
});

describe("masking matches the Python reference", () => {
  for (const [input, want] of cases.masks.email) it(`email ${input}`, () => expect(maskEmail(input)).toBe(want));
  for (const [input, want] of cases.masks.phone) it(`phone ${input}`, () => expect(maskPhone(input)).toBe(want));
});

describe("number formatting", () => {
  it("compacts", () => {
    expect(compact(812)).toBe("812");
    expect(compact(45_210)).toBe("45.2K");
    expect(compact(2_134_567)).toBe("2.1M");
    expect(compact(175_000_000)).toBe("175M");
  });
});

describe("plain-words description", () => {
  it("uses labels and the same grouping as the expression", () => {
    expect(describeGroups([
      { id: "1", traits: [{ code: "h", label: "Homeowner" }] },
      { id: "2", traits: [{ code: "s", label: "Solar" }, { code: "e", label: "EVs" }] },
      { id: "3", traits: [{ code: "r", label: "Renter" }], exclude: true },
    ])).toBe("Homeowner AND (Solar OR EVs) AND NOT Renter");
    expect(describeGroups([{ id: "1", traits: [] }])).toBe("Everyone");
  });
});
