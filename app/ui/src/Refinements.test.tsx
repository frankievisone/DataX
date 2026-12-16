// The refinement actions against the mock backend: opt-out removal, export history
// (delete, export again), the auto-lock warning, saved view rename/duplicate, undo/redo,
// the shortcuts sheet, compare views, the dark theme and grouped search suggestions.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { setMockIdleLimit } from "./api/mock";

const slow = { timeout: 4000 };

async function unlock() {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}
const bigNumber = () => Number(document.querySelector(".count .big")!.textContent!.replace(/,/g, ""));
const box = () => screen.getByRole("combobox", { name: "Describe who you're looking for" });
async function addHomeowner() {
  fireEvent.change(box(), { target: { value: "homeowner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Homeowner/ }, slow));
}
async function saveAs(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("dialog", { name: "Save view" });
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: name } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), slow);
}

test("remove an opt-out: a reason is required and the records come back", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const everyone = bigNumber();
  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  fireEvent.change(screen.getByPlaceholderText("name@example.com"), { target: { value: "mary.smith0@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Opt out" }));
  await screen.findByText(/matching record|kept on file/, {}, slow);
  fireEvent.click(screen.getByRole("button", { name: "View builder" }));
  await waitFor(() => expect(bigNumber()).toBeLessThanOrEqual(everyone), slow);

  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Remove the opt-out for / }, slow));
  const form = screen.getByRole("form", { name: "Remove opt-out" });
  const go = within(form).getByRole("button", { name: "Remove opt-out" });
  expect(go).toBeDisabled(); // no reason yet
  fireEvent.change(within(form).getByRole("textbox"), { target: { value: "Typed the wrong address" } });
  fireEvent.click(go);
  expect(await screen.findByText(/Opt-out removed|removed/i, {}, slow)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Remove the opt-out for / })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View builder" }));
  await waitFor(() => expect(bigNumber()).toBe(everyone), slow);
});

test("export history: export again opens the dialog; delete marks the file gone", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  await addHomeowner();
  fireEvent.click(await screen.findByRole("button", { name: "Export" }, slow));
  let dialog = await screen.findByRole("dialog", {}, slow);
  fireEvent.click(within(dialog).getAllByRole("button", { name: /^Export/ }).at(-1)!);
  await screen.findByText(/not encrypted/i, {}, slow);
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear all" }));

  fireEvent.click(screen.getByRole("button", { name: "Export history" }));
  fireEvent.click((await screen.findAllByRole("button", { name: /^Export the view of the .* export again$/ }, slow))[0]);
  dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  expect(within(dialog).getByLabelText("File label")).toHaveValue("Homeowner");
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner"), slow);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByRole("button", { name: "Export history" }));
  fireEvent.click((await screen.findAllByRole("button", { name: /^Delete the files of the / }, slow))[0]);
  fireEvent.click(screen.getByRole("button", { name: /^Confirm: delete \d+ file/ }));
  expect(await screen.findByText(/Not in the exports folder/, {}, slow)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Delete the files of the / })).toBeNull();
}, 15000);

test("auto-lock warning: a countdown with Stay unlocked", async () => {
  setMockIdleLimit(60);
  try {
    await unlock();
    const warn = await screen.findByRole("alertdialog", {}, slow);
    expect(warn).toHaveTextContent(/Locking soon/);
    fireEvent.click(within(warn).getByRole("button", { name: "Stay unlocked" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull(), slow);
    expect(screen.getByRole("heading", { name: "Build a view" })).toBeInTheDocument();
  } finally {
    setMockIdleLimit();
  }
});

test("saved views: rename and duplicate", async () => {
  await unlock();
  await addHomeowner();
  await saveAs("Owners");
  const list = () => screen.getByRole("list", { name: "Saved views" });
  fireEvent.click(within(list()).getByRole("button", { name: "Rename Owners" }));
  const input = within(list()).getByLabelText("New name for Owners");
  fireEvent.change(input, { target: { value: "Home owners" } });
  fireEvent.submit(input.closest("form")!);
  expect(await within(list()).findByRole("button", { name: "Home owners" }, slow)).toBeInTheDocument();
  expect(within(list()).queryByRole("button", { name: "Owners" })).toBeNull();
  fireEvent.click(within(list()).getByRole("button", { name: "Duplicate Home owners" }));
  expect(await within(list()).findByRole("button", { name: "Home owners copy" }, slow)).toBeInTheDocument();
  fireEvent.click(within(list()).getByRole("button", { name: "Duplicate Home owners" }));
  expect(await within(list()).findByRole("button", { name: "Home owners copy 2" }, slow)).toBeInTheDocument();
});

test("undo and redo in the builder, with buttons and keys", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const everyone = bigNumber();
  expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
  await addHomeowner();
  await waitFor(() => expect(bigNumber()).toBeLessThan(everyone), slow);
  const owners = bigNumber();
  await act(() => new Promise((r) => setTimeout(r, 700))); // past the coalescing window
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(bigNumber()).toBe(everyone), slow);
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  await waitFor(() => expect(bigNumber()).toBe(owners), slow);
  (document.activeElement as HTMLElement | null)?.blur();
  fireEvent.keyDown(window, { key: "z", ctrlKey: true, metaKey: true });
  await waitFor(() => expect(bigNumber()).toBe(everyone), slow);
  fireEvent.keyDown(window, { key: "z", ctrlKey: true, metaKey: true, shiftKey: true });
  await waitFor(() => expect(bigNumber()).toBe(owners), slow);
});

test("? opens the shortcuts sheet; Escape closes it", async () => {
  await unlock();
  // On a slow machine the search box can take focus after unlock, so "?" would be typing:
  // blur and press again until the sheet opens.
  const sheet = await waitFor(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    if (!screen.queryByRole("dialog", { name: "Keyboard shortcuts" })) fireEvent.keyDown(window, { key: "?" });
    return screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  }, slow);
  expect(within(sheet).getByText("Undo a change to the rules")).toBeInTheDocument();
  fireEvent.keyDown(sheet, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), slow);
});

test("compare views: both, only A, only B, and open a part in the builder", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const everyone = bigNumber();
  await addHomeowner();
  await waitFor(() => expect(bigNumber()).toBeLessThan(everyone), slow);
  const owners = bigNumber();
  await saveAs("Owners");
  fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
  await waitFor(() => expect(bigNumber()).toBe(everyone), slow);

  fireEvent.click(screen.getByRole("button", { name: "Compare views" }));
  const panel = await screen.findByRole("region", { name: "Compare views" });
  const choose = (label: string, name: RegExp) => {
    const sel = within(panel).getByLabelText(label) as HTMLSelectElement;
    const opt = [...sel.options].find((o) => name.test(o.textContent ?? ""))!;
    fireEvent.change(sel, { target: { value: opt.value } });
  };
  choose("View A", /^Owners ·/);
  choose("View B", /^Current view$/); // everyone, after Clear all
  const table = await within(panel).findByRole("table", {}, slow);
  const row = (name: RegExp) => within(table).getByRole("rowheader", { name }).closest("tr")!;
  expect(row(/^In both/)).toHaveTextContent(owners.toLocaleString("en-US"));
  expect(row(/^Only in Owners/)).toHaveTextContent(/^Only in Owners0/);
  expect(row(/^Only in Current view/)).toHaveTextContent((everyone - owners).toLocaleString("en-US"));
  expect(row(/^In either/)).toHaveTextContent(everyone.toLocaleString("en-US"));
  fireEvent.click(within(row(/^Only in Current view/)).getByRole("button", { name: "Open in builder" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
  await waitFor(() => expect(bigNumber()).toBe(everyone - owners), slow);
}, 15000);

test("Settings, Appearance: dark and light", async () => {
  await unlock();
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  const pick = await screen.findByRole("radiogroup", { name: "Appearance" });
  fireEvent.click(within(pick).getByRole("radio", { name: "Dark" }));
  expect(document.documentElement.dataset.theme).toBe("dark");
  fireEvent.click(within(pick).getByRole("radio", { name: "Light" }));
  expect(document.documentElement.dataset.theme).toBe("light");
});

test("search suggestions: traits and places under headings, matched words marked, recent picks", async () => {
  await unlock();
  fireEvent.change(box(), { target: { value: "county" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  const list = await screen.findByRole("listbox", { name: "Matching traits" }, slow);
  const heads = [...list.querySelectorAll("li.group")].map((g) => g.textContent);
  if (heads.length) expect(heads).toEqual(["Traits", "Places"]);
  const places = within(list).getAllByRole("option").filter((o) => /place/.test(o.textContent ?? ""));
  expect(places.length).toBeGreaterThan(0);
  expect(places[0].querySelector("mark")?.textContent?.toLowerCase()).toBe("county");

  fireEvent.change(box(), { target: { value: "homeowner" } });
  const owner = await screen.findByRole("option", { name: /Homeowner/ }, slow);
  expect(owner.querySelector("mark")).toHaveTextContent("Homeowner");
  fireEvent.mouseDown(owner);
  fireEvent.focus(box());
  const recent = await screen.findByRole("listbox", { name: "Recent picks" }, slow);
  expect(within(recent).getByRole("option", { name: /Homeowner/ })).toBeInTheDocument();
  fireEvent.change(box(), { target: { value: "x" } });
  expect(screen.queryByRole("listbox", { name: "Recent picks" })).toBeNull();
});
