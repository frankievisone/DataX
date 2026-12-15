// What the export dialog asks the core to write must not change when the dialog is restyled.
// Every scenario records the exact arguments passed to api.export; the snapshot was taken
// from the dialog before the DataX redesign, so any drift in formats, columns, identifier
// caps, splitting or data-sheet settings fails here.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api, type Audience } from "../api";
import { MOCK_LAYOUTS } from "../api/mock";
import { ExportDialog } from "./Dialogs";

const PERSON = { entity: "person", expr: "geo.state=OH" } as Audience;
const PAB: Audience = { entity: "person", expr: "geo.state=OH", employer_expr: "techstack.Salesforce" };
const BIZ = { entity: "business", expr: "geo.state=OH" } as Audience;
const KINDS = ["email", "maid", "phone"];

afterEach(() => vi.restoreAllMocks());

async function exportWith(audience: Audience, setup: (d: HTMLElement) => void) {
  const spy = vi.spyOn(api, "export").mockResolvedValue({
    path: "/x/a.csv", paths: ["/x/a.csv"], rows: 1, records: 1, seconds: 0.1, data_sheet: null,
  } as never);
  render(<ExportDialog audience={audience} count={120} defaultLabel="Ohio test" layouts={MOCK_LAYOUTS} kinds={KINDS} onClose={() => {}} />);
  const d = screen.getByRole("dialog", { name: "Export" });
  setup(d);
  const go = within(d).getByRole("button", { name: /^Export (file|[\d,]+ rows)$/ });
  fireEvent.click(go);
  await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
  const [aud, opts] = spy.mock.calls[0];
  spy.mockRestore();
  return { aud, opts };
}

const pick = (d: HTMLElement, label: string) => fireEvent.click(within(d).getByLabelText(label));

test("formats offered per audience", () => {
  render(<ExportDialog audience={BIZ} count={5} layouts={MOCK_LAYOUTS} kinds={KINDS} onClose={() => {}} />);
  const radios = screen.getAllByRole("radio").map((r) => (r as HTMLInputElement).value);
  expect(radios).toMatchSnapshot("business formats");
});

test("export arguments stay identical", async () => {
  const runs: Record<string, unknown> = {};
  const scenario = async (name: string, aud: Audience, setup: (d: HTMLElement) => void = () => {}) => {
    runs[name] = await exportWith(aud, setup);
    cleanup();
  };
  await scenario("standard, defaults", PERSON);
  await scenario("standard, employer filter", PAB);
  await scenario("standard, without phones and ZIP", PERSON, (d) => {
    fireEvent.click(within(d).getByLabelText("phones"));
    fireEvent.click(within(d).getByLabelText("ZIP"));
  });
  await scenario("standard, 1 identifier, split 2000, no data sheet", PERSON, (d) => {
    fireEvent.change(within(d).getByLabelText(/per record/), { target: { value: "1" } });
    fireEvent.change(within(d).getByLabelText("Rows per file"), { target: { value: "2000" } });
    fireEvent.click(within(d).getByLabelText(/Data sheet/));
  });
  for (const l of ["emails", "phones", "mailing", "meta", "google", "maids_meta", "maids_google"]) {
    const label = MOCK_LAYOUTS.find((x) => x.name === l)!.label;
    await scenario(`${l}, defaults`, PERSON, (d) => pick(d, label));
  }
  await scenario("emails, 2 per record, split 5000", PERSON, (d) => {
    pick(d, MOCK_LAYOUTS.find((x) => x.name === "emails")!.label);
    fireEvent.change(within(d).getByLabelText(/per record/), { target: { value: "2" } });
    fireEvent.click(within(d).getByLabelText(/Split into files/));
    fireEvent.change(within(d).getByLabelText("Rows per file"), { target: { value: "5000" } });
  });
  await scenario("business, standard defaults", BIZ);
  await scenario("business, meta", BIZ, (d) => pick(d, MOCK_LAYOUTS.find((x) => x.name === "meta")!.label));
  expect(runs).toMatchSnapshot();
});

test("split below 1,000 rows cannot run", () => {
  render(<ExportDialog audience={PERSON} count={120} layouts={MOCK_LAYOUTS} kinds={KINDS} onClose={() => {}} />);
  const d = screen.getByRole("dialog", { name: "Export" });
  fireEvent.change(within(d).getByLabelText("Rows per file"), { target: { value: "999" } });
  expect(within(d).getByRole("button", { name: /^Export [\d,]+ rows$/ })).toBeDisabled();
});
