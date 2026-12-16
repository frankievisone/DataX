// Session twelve: first-run guide, export presets, export from Compare, opt-out activity,
// saved view folders and notes, pinned and resized columns. Own file, so the mock starts empty.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { DEFAULT_W, orderColumns, pinOffsets } from "./screens/Results";

const slow = { timeout: 4000 };

async function unlock() {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}

async function addTrait(text: string, name: RegExp) {
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.mouseDown(await screen.findByRole("option", { name }, slow));
}

async function saveAs(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("dialog", { name: "Save view" });
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: name } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name }, slow);
}

test("column order and pinned offsets", () => {
  expect(orderColumns(["a", "b", "c", "d"], ["c", "x", "a"])).toEqual(["c", "a", "b", "d"]);
  expect(pinOffsets(["c", "a", "b"], ["c", "a"], { c: 100 })).toEqual({ c: 0, a: 100 });
  expect(pinOffsets(["c", "a", "b"], ["c", "a"], {})).toEqual({ c: 0, a: DEFAULT_W });
  expect(pinOffsets(["b", "c"], ["c"], {})).toEqual({});
});

test("first-run guide shows on a new drive, closes, and comes back from Settings", async () => {
  await unlock();
  const guide = await screen.findByRole("region", { name: "Build your first view in four steps" }, slow);
  expect(within(guide).getAllByRole("listitem")).toHaveLength(4);
  fireEvent.click(within(guide).getByRole("button", { name: "Got it" }));
  expect(screen.queryByRole("region", { name: /first view/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  fireEvent.click(await screen.findByRole("button", { name: "Show the getting-started guide" }));
  expect(await screen.findByRole("region", { name: /first view/ })).toBeInTheDocument();
});

test("export presets: save the dialog's choices, apply them later, delete with two clicks", async () => {
  await unlock();
  await addTrait("homeowner", /Homeowner/);
  fireEvent.click(await screen.findByRole("button", { name: "Export" }, slow));
  let dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  const sheet = () => within(dialog).getByRole("checkbox", { name: /Data sheet/ }) as HTMLInputElement;
  expect(sheet().checked).toBe(true);
  fireEvent.click(sheet());
  fireEvent.click(within(dialog).getByRole("button", { name: "Save as preset…" }));
  fireEvent.change(within(dialog).getByLabelText("Preset name"), { target: { value: "  No   sheet " } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save preset" }));
  await within(dialog).findByText('Saved preset "No sheet".', {}, slow);
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  expect(sheet().checked).toBe(true);
  const pick = within(dialog).getByLabelText("Preset") as HTMLSelectElement;
  await waitFor(() => expect(within(pick).getByRole("option", { name: "No sheet" })).toBeInTheDocument(), slow);
  fireEvent.change(pick, { target: { value: "No sheet" } });
  expect(sheet().checked).toBe(false);
  within(dialog).getByText('Applied "No sheet".');

  const del = within(dialog).getByRole("button", { name: "Delete preset" });
  fireEvent.click(del);
  fireEvent.click(within(dialog).getByRole("button", { name: "Click again to delete" }));
  await within(dialog).findByText('Deleted preset "No sheet".', {}, slow);
  expect(within(pick).queryByRole("option", { name: "No sheet" })).toBeNull();
});

test("compare views: export one part on its own", async () => {
  await unlock();
  await addTrait("homeowner", /Homeowner/);
  await saveAs("Owners");
  fireEvent.click(screen.getByRole("button", { name: "New view" }));
  fireEvent.click(screen.getByRole("button", { name: "Compare views" }));
  const exportBoth = await screen.findByRole("button", { name: "Export In both" }, slow);
  const row = exportBoth.closest("tr")!;
  const n = row.querySelector("td.num")!.textContent!;
  fireEvent.click(exportBoth);
  const dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  expect(within(dialog).getByRole("heading", { level: 2 }).textContent).toBe(`Export ${n} people`);
  expect((within(dialog).getByLabelText("File label") as HTMLInputElement).value).toBe("In both");
});

test("opt-out activity lists adds and removals, masked", async () => {
  await unlock();
  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  fireEvent.change(screen.getByPlaceholderText("name@example.com"), { target: { value: "mary.smith0@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Opt out" }));
  await screen.findByText(/matching record|kept on file/, {}, slow);
  fireEvent.click(screen.getByText("Activity log"));
  const log = await waitFor(() => {
    const t = document.querySelector("table.optout-log");
    expect(t).toBeTruthy();
    return t as HTMLElement;
  }, slow);
  await within(log).findByText("Added", {}, slow);
  expect(log.textContent).not.toContain("mary.smith0@example.com");
});

test("saved views: folder and note; folders group the side panel; rename keeps them", async () => {
  await unlock();
  await addTrait("homeowner", /Homeowner/);
  await saveAs("Owners");
  fireEvent.click(screen.getByRole("button", { name: "Folder and note of Owners" }));
  const dialog = await screen.findByRole("dialog", { name: "View details" });
  fireEvent.change(within(dialog).getByLabelText("Folder"), { target: { value: " Spring   mailers " } });
  fireEvent.change(within(dialog).getByLabelText("Note"), { target: { value: "For the Ohio client" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save details" }));
  const item = await screen.findByRole("button", { name: "Owners, in Spring mailers" }, slow);
  expect(item.getAttribute("title")).toContain("For the Ohio client");
  expect(document.querySelector(".saved li.folder")!.textContent).toBe("Spring mailers");

  fireEvent.click(screen.getByRole("button", { name: "Rename Owners" }));
  const input = screen.getByLabelText("New name for Owners");
  fireEvent.change(input, { target: { value: "Home owners" } });
  fireEvent.submit(input.closest("form")!);
  const renamed = await screen.findByRole("button", { name: "Home owners, in Spring mailers" }, slow);
  expect(renamed.getAttribute("title")).toContain("For the Ohio client");
});

test("results: pin and resize columns; a saved view remembers them", async () => {
  await unlock();
  await addTrait("homeowner", /Homeowner/);
  await saveAs("Owners");
  const headers = () => [...document.querySelectorAll(".results thead th")].map((th) => th.getAttribute("aria-label"));
  const columnsBtn = await screen.findByRole("button", { name: "Columns" }, slow);
  await waitFor(() => expect(headers().filter(Boolean).length).toBeGreaterThan(3), slow);
  const last = headers()[headers().length - 1]!;
  fireEvent.click(columnsBtn);
  fireEvent.click(screen.getByRole("button", { name: `Pin ${last} to the left` }));
  await waitFor(() => expect(headers()[0]).toBe(last));
  const handle = screen.getByRole("separator", { name: `Resize ${last}` });
  fireEvent.keyDown(handle, { key: "ArrowRight" });
  await waitFor(() => expect(Number(screen.getByRole("separator", { name: `Resize ${last}` }).getAttribute("aria-valuenow"))).toBe(DEFAULT_W + 16));

  // Away and back: the saved view brings its layout with it.
  fireEvent.click(screen.getByRole("button", { name: "New view" }));
  await waitFor(() => expect(headers()[0]).not.toBe(last), slow);
  fireEvent.click(screen.getByRole("button", { name: "Owners" }));
  await waitFor(() => expect(headers()[0]).toBe(last), slow);
  expect((document.querySelector(".results thead th") as HTMLElement).style.width).toBe(`${DEFAULT_W + 16}px`);

  const cols = await screen.findByRole("button", { name: "Columns" }, slow);
  if (cols.getAttribute("aria-expanded") !== "true") fireEvent.click(cols);
  fireEvent.click(screen.getByRole("button", { name: "Reset columns" }));
  await waitFor(() => expect(headers()[0]).not.toBe(last));
});
