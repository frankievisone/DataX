// End-to-end flow against the mock backend: unlock, build an audience, preview, opt out.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";

const slow = { timeout: 4000 };

async function unlock() {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow); // drive list loaded, so Unlock can enable
  const pass = screen.getByLabelText("Passphrase");
  fireEvent.change(pass, { target: { value: "wrong" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(/Wrong passphrase/);
  expect((screen.getByLabelText("Passphrase") as HTMLInputElement).value).toBe(""); // cleared
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}

/** The results table once real rows (not the loading skeleton) are in. */
async function dataTable() {
  let t: HTMLElement | undefined;
  await waitFor(() => {
    t = screen.getAllByRole("table").find((x) => !x.querySelector(".sk") && (x.querySelectorAll("tbody tr")[0]?.textContent ?? "") !== "");
    expect(t).toBeTruthy();
  }, slow);
  return t!;
}

function bigNumber() {
  return Number(document.querySelector(".count .big")!.textContent!.replace(/,/g, ""));
}

test("unlock, add a trait, see the count drop and masked results", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  expect(screen.getByText("Synthetic data")).toBeInTheDocument();

  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: "homeowner" } });
  const option = await screen.findByRole("option", { name: /Homeowner/ }, slow);
  fireEvent.mouseDown(option);
  await waitFor(() => expect(bigNumber()).toBeLessThan(4000), slow);
  expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner");

  const table = await dataTable();
  const firstRow = within(table).getAllByRole("row")[1];
  // contacts hidden by default: availability flags only, no values
  expect(within(firstRow).getAllByText(/^(Email|Phone|None)$/).length).toBeGreaterThan(0);
  expect(table.textContent).not.toMatch(/@|\*\*\*\*|\(\d{3}\)/);
  expect(within(table).getByRole("columnheader", { name: /available contact/i })).toBeInTheDocument();
});

test("opt-outs reduce the count everywhere", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const before = bigNumber();
  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  fireEvent.change(screen.getByPlaceholderText("name@example.com"), { target: { value: "mary.smith0@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Opt out" }));
  await screen.findByText(/matching record|kept on file/, {}, slow);
  fireEvent.click(screen.getByRole("button", { name: "View builder" }));
  await waitFor(() => expect(bigNumber()).toBeLessThanOrEqual(before), slow);
});

test("location picker adds places to a location group", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  fireEvent.click(screen.getByRole("button", { name: "+ Add location" }));
  const picker = await screen.findByRole("region", { name: "Location picker" });
  const ohio = await within(picker).findByRole("button", { name: /^State: OH/ }, slow);
  fireEvent.click(ohio);
  await waitFor(() => expect(bigNumber()).toBeLessThan(4000), slow);
  expect(screen.getByText("Located in")).toBeInTheDocument();
  expect(within(picker).getByRole("button", { name: /^State: OH/ })).toBeDisabled(); // already chosen
  // Drill into a state: its counties are listed.
  fireEvent.click(within(picker).getByRole("button", { name: "Places in State: TX" }));
  expect(await within(picker).findAllByRole("button", { name: /County: TX:County/ }, slow)).not.toHaveLength(0);
}, 15000);

test("save, reopen as groups with labels, and the advanced editor round-trips", async () => {
  await unlock();
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: "homeowner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Homeowner/ }, slow));
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner"), slow);

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("dialog", { name: "Save view" });
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Owners" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  const saved = await screen.findByRole("button", { name: "Owners" }, slow);

  fireEvent.click(screen.getByRole("button", { name: "New view" }));
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  fireEvent.click(saved);
  expect(await screen.findByText("Homeowner", { selector: ".chip-text" }, slow)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Advanced expression" }));
  const raw = screen.getByLabelText("Expression") as HTMLTextAreaElement;
  expect(raw.value).toBe("household.is_home_owner=true");
  fireEvent.change(raw, { target: { value: "household.is_home_owner=true AND (" } });
  expect(await screen.findByText("The expression ends too early")).toBeInTheDocument();
  fireEvent.change(raw, { target: { value: "household.is_home_owner=true OR (geo.state=OH AND geo.state=TX)" } });
  fireEvent.click(screen.getByRole("button", { name: "Advanced expression" }));
  expect(await screen.findByText(/can't be shown as rules/)).toBeInTheDocument();
  fireEvent.change(raw, { target: { value: "geo.state=OH AND NOT household.is_home_owner=true" } });
  fireEvent.click(screen.getByRole("button", { name: "Advanced expression" }));
  expect(await screen.findByText("Homeowner", { selector: ".chip-text" }, slow)).toBeInTheDocument();
  expect(screen.getByText("But not")).toBeInTheDocument();
});

test("export with chosen columns, then see it in the export log", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  await screen.findByRole("table", {}, slow);
  fireEvent.click(await screen.findByRole("button", { name: "Export" }, slow));
  const dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  fireEvent.change(within(dialog).getByLabelText("File label"), { target: { value: "Everyone test" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "None" }));
  expect(within(dialog).getByRole("button", { name: /Export 4,000 rows/ })).toBeDisabled();
  fireEvent.click(within(dialog).getByLabelText("first name"));
  fireEvent.click(within(dialog).getByLabelText("emails"));
  expect(within(dialog).queryByText(/Do Not Call/)).toBeNull(); // phones not chosen
  fireEvent.click(within(dialog).getByRole("button", { name: /Export 4,000 rows/ }));
  expect(await within(dialog).findByText(/This CSV is not encrypted/, {}, { timeout: 6000 })).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  fireEvent.click(screen.getByRole("button", { name: "Export history" }));
  expect(await screen.findByText("Everyone-test-2026-12-13.csv", {}, slow)).toBeInTheDocument();
  expect(within(screen.getByRole("main")).getByText("4,000")).toBeInTheDocument();
}, 15000);

test("export a hashed Meta file split into parts, with a data sheet", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  fireEvent.click(await screen.findByRole("button", { name: "Export" }, slow));
  const dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  const formats = within(dialog).getByRole("radiogroup", { name: "Format" });
  // Six contact formats plus the two mobile-ID ones (the mock drive has mobile ad IDs).
  expect(within(formats).getAllByRole("radio")).toHaveLength(8);
  fireEvent.click(within(formats).getByLabelText("Meta upload (hashed)"));
  expect(within(dialog).queryByText("Columns")).toBeNull(); // columns only for full records
  expect(within(dialog).getByText(/every value SHA-256 hashed/)).toBeInTheDocument();
  expect(within(dialog).getByText(/never audiences built on sensitive traits/)).toBeInTheDocument();
  const rows = within(dialog).getByLabelText("Rows per file");
  fireEvent.change(rows, { target: { value: "50" } });
  expect(within(dialog).getByRole("alert")).toHaveTextContent(/at least 1,000/);
  expect(within(dialog).getByRole("button", { name: "Export file" })).toBeDisabled();
  fireEvent.change(rows, { target: { value: "1000" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Export file" }));
  expect(await within(dialog).findByText(/These CSV files are not encrypted/, {}, { timeout: 6000 })).toBeInTheDocument();
  expect(within(dialog).getByText(/in 4 files/)).toBeInTheDocument();
  expect(within(dialog).getByText(/-004\.csv$/)).toBeInTheDocument();
  expect(within(dialog).getByText(/-datasheet\.txt$/)).toBeInTheDocument();
}, 15000);

test("phone list shows the do-not-call note and a per-record choice", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  fireEvent.click(await screen.findByRole("button", { name: "Export" }, slow));
  const dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  fireEvent.click(within(dialog).getByLabelText("Phone list"));
  expect(within(dialog).getByText(/Do Not Call/)).toBeInTheDocument();
  expect(within(dialog).getByLabelText(/Phones per record/)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByLabelText("Mailing list"));
  expect(within(dialog).queryByLabelText(/per record/)).toBeNull();
}, 15000);

test("opt out by name and ZIP, import a CSV, and see data info", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBe(4000), slow);
  const rows = within(await dataTable()).getAllByRole("row");
  const cells = within(rows[1]).getAllByRole("cell").map((c) => c.textContent!);
  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  fireEvent.change(screen.getByLabelText("Identify by"), { target: { value: "name" } });
  fireEvent.change(screen.getByLabelText("First name"), { target: { value: cells[0].toUpperCase() } });
  fireEvent.change(screen.getByLabelText("Last name"), { target: { value: cells[1] } });
  fireEvent.change(screen.getByLabelText("ZIP"), { target: { value: cells[4] } });
  fireEvent.click(screen.getByRole("button", { name: "Opt out" }));
  expect(await screen.findByText(/Opted out \d+ matching/, {}, slow)).toBeInTheDocument();
  expect(screen.getAllByText("(name)").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Import a CSV…" }));
  expect(await screen.findByText(/Read 2 row\(s\)/, {}, slow)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Local dataset/ }));
  expect(await screen.findByText("Active opt-outs")).toBeInTheDocument();
  expect(screen.getByText(/Synthetic test data/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "View builder" }));
  await waitFor(() => expect(bigNumber()).toBeLessThan(4000), slow);
});

test("results scroll loads later pages; reveal shows contacts", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(3000), slow); // earlier tests opted some out
  const table = await dataTable();
  expect(table.textContent).not.toMatch(/@example\.com/);
  const wrap = document.querySelector(".table-wrap") as HTMLDivElement;
  wrap.scrollTop = 32 * 2500;
  fireEvent.scroll(wrap);
  await waitFor(() => expect(screen.getByText(/Showing 2,[45]\d\d–/)).toBeInTheDocument(), slow);
  await waitFor(() => expect(document.querySelector("tr.placeholder")).toBeNull(), slow);
  fireEvent.click(screen.getByLabelText("Reveal contacts"));
  expect(await screen.findByText(/Contacts are visible/)).toBeInTheDocument();
  await waitFor(() => expect(document.querySelector("tbody")!.textContent).toMatch(/@example\.com/), slow);
}, 15000);

test("keyboard shortcut locks the app", async () => {
  await unlock();
  // Unlock finishes on a short timer, so the shortcut listener may attach a frame after the
  // page paints; press until it is listening (locking twice is harmless).
  await waitFor(() => {
    if (!screen.queryByText(/^Locked\. Enter the passphrase/)) fireEvent.keyDown(window, { key: "l", ctrlKey: true });
    expect(screen.getByText(/^Locked\. Enter the passphrase/)).toBeInTheDocument();
  }, slow);
});

test("Ctrl+E opens the export dialog and Enter in the file label exports", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(3000), slow); // earlier tests opt out a few
  fireEvent.keyDown(window, { key: "e", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Export" }, slow);
  const label = within(dialog).getByLabelText("File label");
  fireEvent.change(label, { target: { value: "Keyboard" } });
  fireEvent.keyDown(label, { key: "Enter" });
  expect(await within(dialog).findByText(/This CSV is not encrypted/, {}, { timeout: 6000 })).toBeInTheDocument();
}, 15000);

test("rules: the search adds AND rows, + Or adds to a row, exclusions, and reach tiles", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(3000), slow);
  const everyone = bigNumber();
  const hero = screen.getByRole("region", { name: "Live count" });
  await waitFor(() => expect(within(hero).getByText("With email").previousSibling!.textContent).toMatch(/^\d[\d,]*$/), slow);

  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: "homeowner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Homeowner/ }, slow));
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner"), slow);
  await waitFor(() => expect(bigNumber()).toBeLessThan(everyone), slow);
  const owners = bigNumber();

  // "+ Or" widens the same row.
  fireEvent.click(screen.getByRole("button", { name: "+ Or" }));
  fireEvent.change(screen.getByLabelText("Search traits for this rule"), { target: { value: "renter" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Renter/ }, slow));
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner or Renter"), slow);
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(owners), slow);
  expect(screen.getByText("or")).toBeInTheDocument();

  // "+ Exclude" adds a "But not" row.
  fireEvent.click(screen.getByRole("button", { name: "+ Exclude" }));
  expect(screen.getByText("But not")).toBeInTheDocument();
  fireEvent.change(screen.getByPlaceholderText("Who to leave out…"), { target: { value: "renter" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Renter/ }, slow));
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toMatch(/, excluding Renter$/), slow);
  await waitFor(() => expect(bigNumber()).toBe(owners), slow); // (owners OR renters) AND NOT renters = owners
  const reach = within(hero).getByText("With email").previousSibling!.textContent!.replace(/,/g, "");
  expect(Number(reach)).toBeLessThanOrEqual(owners);
}, 20000);

test("insight: breakdowns with readout and table view, + Add a standout, export the insight", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(3000), slow);
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: "homeowner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Homeowner/ }, slow));
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner"), slow);
  const before = bigNumber();

  fireEvent.click(await screen.findByRole("tab", { name: "Insight" }, slow));
  const panel = await screen.findByRole("region", { name: "Insight" });
  const age = await within(panel).findByRole("region", { name: "Age" }, slow);
  const bars = within(age).getAllByRole("listitem");
  expect(bars.map((b) => b.querySelector(".bar-label")!.textContent)).toEqual(
    ["18-24", "25-34", "35-44", "45-54", "55-64", "65-74", "75+", "Unknown"]); // natural order
  fireEvent.focus(bars[1]);
  expect(within(age).getByText(/in this view/).textContent).toMatch(/^25-34: [\d,]+ in this view \(\d/);
  fireEvent.click(within(panel).getByLabelText("Table view"));
  expect(within(age).getByRole("table")).toBeInTheDocument();

  // The homeowner trait is in the definition, so it is never a standout.
  const add = within(panel).getAllByRole("button", { name: /^Add .* to the view$/ });
  expect(add.some((b) => /Homeowner/.test(b.getAttribute("aria-label")!))).toBe(false);
  const name = add[0].getAttribute("aria-label")!.replace(/^Add (.*) to the view$/, "$1");
  fireEvent.click(add[0]);
  await waitFor(() => expect(bigNumber()).toBeLessThan(before), slow);
  expect(document.querySelector(".count .description")!.textContent).toMatch(new RegExp(`^Homeowner,? and ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));

  const exportInsight = within(screen.getByRole("region", { name: "Insight" })).getByRole("button", { name: "Export insight (CSV)" });
  await waitFor(() => expect(exportInsight).toBeEnabled(), slow); // the insight reloads for the new audience first
  fireEvent.click(exportInsight);
  expect(await screen.findByText(/-insight-2026-12-13\.csv/, {}, slow)).toBeInTheDocument();
}, 20000);

test("All categories: browse a category, filter, switch groups, add a trait", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(3000), slow);
  const before = bigNumber();
  fireEvent.click(screen.getByRole("button", { name: "All filters" }));
  const browser = await screen.findByRole("region", { name: "All categories" });
  const cats = within(browser).getByRole("navigation", { name: "Categories" });
  const names = (await within(cats).findAllByRole("button", {}, slow)).map((b) => b.firstChild!.textContent);
  expect(names[0]).toBe("All filters");
  expect(names.slice(1)).toEqual([...names.slice(1)].sort());
  fireEvent.click(within(cats).getByRole("button", { name: /^Household/ }));
  await within(browser).findByRole("heading", { name: "Household" }, slow);
  // groups: is_home_owner / has_children...
  const groups = within(browser).getByRole("tablist", { name: "Groups" });
  fireEvent.click(within(groups).getByRole("tab", { name: /^Home owner/ }));
  await waitFor(() => expect(within(browser).getAllByRole("button", { name: /^Add / }).length).toBeLessThanOrEqual(2), slow);
  fireEvent.click(within(groups).getByRole("tab", { name: "All" }));
  fireEvent.change(within(browser).getByLabelText("Filter traits"), { target: { value: "homeOWNER" } });
  await waitFor(() => expect(within(browser).getAllByRole("button", { name: /^Add / }).map((b) => b.getAttribute("aria-label"))).toEqual(["Add Homeowner"]), slow);
  fireEvent.click(within(browser).getByRole("button", { name: "Add Homeowner" }));
  await waitFor(() => expect(bigNumber()).toBeLessThan(before), slow);
  expect(within(browser).getByText("Added")).toBeInTheDocument();
  fireEvent.change(within(browser).getByLabelText("Filter traits"), { target: { value: "nothing like this" } });
  expect(await within(browser).findByText(/No traits match/, {}, slow)).toBeInTheDocument();
}, 20000);

test("empty audience: starters fill the search, no-match message, save confirms, dialogs return focus", async () => {
  await unlock();
  const box = screen.getByRole("combobox", { name: "Describe who you're looking for" });
  fireEvent.click(screen.getByRole("button", { name: "dog owners but not renters" }));
  expect(box).toHaveValue("dog owners but not renters");
  expect(box).toHaveFocus();
  fireEvent.change(box, { target: { value: "homeowners" } });
  await screen.findByRole("option", { name: /Homeowner/ }, slow);
  expect(box).toHaveAttribute("aria-expanded", "true");
  expect(box.getAttribute("aria-activedescendant")).toBeTruthy();
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(document.querySelector(".count .description")!.textContent).toBe("Homeowner"), slow);
  expect(screen.queryByRole("button", { name: "dog owners but not renters" })).toBeNull(); // starters go once a rule exists

  fireEvent.change(box, { target: { value: "zzqx nothing" } });
  expect(await screen.findByText(/No traits or places match “zzqx nothing”/, {}, slow)).toBeInTheDocument();
  fireEvent.change(box, { target: { value: "" } });

  const saveBtn = screen.getByRole("button", { name: "Save" });
  saveBtn.focus();
  fireEvent.click(saveBtn);
  const dialog = await screen.findByRole("dialog", { name: "Save view" });
  expect(within(dialog).getByLabelText("Name")).toHaveFocus();
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Owners" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Saved “Owners”", {}, slow)).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(saveBtn).toHaveFocus();
});

test("narrow windows: the menu opens the rail as a drawer; Escape closes it and returns focus", async () => {
  await unlock();
  const menu = screen.getByRole("button", { name: "Menu" });
  expect(menu).toHaveAttribute("aria-expanded", "false");
  expect(menu).toHaveAttribute("aria-controls", "side");
  fireEvent.click(menu);
  expect(menu).toHaveAttribute("aria-expanded", "true");
  expect(document.querySelector(".app")).toHaveClass("drawer-open");
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "View builder" })));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(menu).toHaveAttribute("aria-expanded", "false");
  expect(document.activeElement).toBe(menu);
  // Choosing a page closes it too.
  fireEvent.click(menu);
  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  expect(menu).toHaveAttribute("aria-expanded", "false");
  expect(await screen.findByRole("heading", { name: "Opt-outs" })).toBeInTheDocument();
});

test("search type narrows the suggestions to traits or places, and Search searches at once", async () => {
  await unlock();
  const box = screen.getByRole("combobox", { name: "Describe who you're looking for" });
  const types = screen.getByRole("radiogroup", { name: "Search type" });
  expect(within(types).getByRole("radio", { name: "All" })).toHaveAttribute("aria-checked", "true");

  // All: places come back with traits.
  fireEvent.change(box, { target: { value: "county" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  const all = await screen.findAllByRole("option", {}, slow);
  expect(all.some((o) => /place/.test(o.textContent ?? ""))).toBe(true);

  // Places only.
  fireEvent.click(within(types).getByRole("radio", { name: "Places" }));
  expect(within(types).getByRole("radio", { name: "Places" })).toHaveAttribute("aria-checked", "true");
  await waitFor(() => {
    const opts = screen.getAllByRole("option");
    expect(opts.length).toBeGreaterThan(0);
    expect(opts.every((o) => /place/.test(o.textContent ?? ""))).toBe(true);
  }, slow);
  fireEvent.mouseDown(screen.getAllByRole("option")[0]);
  await waitFor(() => expect(document.querySelector(".rule.location")).toBeTruthy(), slow);

  // Arrow keys move the choice (one tab stop): Places -> All (wraps) -> Traits.
  expect(within(types).getByRole("radio", { name: "Places" })).toHaveAttribute("tabindex", "0");
  expect(within(types).getByRole("radio", { name: "All" })).toHaveAttribute("tabindex", "-1");
  fireEvent.keyDown(within(types).getByRole("radio", { name: "Places" }), { key: "ArrowRight" });
  expect(within(types).getByRole("radio", { name: "All" })).toHaveAttribute("aria-checked", "true");
  fireEvent.keyDown(within(types).getByRole("radio", { name: "All" }), { key: "ArrowRight" });
  // Traits only: no places listed.
  expect(within(types).getByRole("radio", { name: "Traits" })).toHaveAttribute("aria-checked", "true");
  fireEvent.change(box, { target: { value: "county" } });
  fireEvent.keyDown(box, { key: "Enter" }); // nothing listed yet: Enter searches now
  await waitFor(() => {
    const opts = screen.queryAllByRole("option");
    const none = screen.queryByText(/No traits match “county”/);
    expect(none || opts.length).toBeTruthy();
    expect(opts.some((o) => /place/.test(o.textContent ?? ""))).toBe(false);
  }, slow);
});

test("Clear all empties the rules; saving an open view offers its own name", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const everyone = bigNumber(); // earlier tests' opt-outs stay in the mock
  const box = screen.getByRole("combobox", { name: "Describe who you're looking for" });
  fireEvent.change(box, { target: { value: "homeowner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Homeowner/ }, slow));
  await waitFor(() => expect(bigNumber()).toBeLessThan(everyone), slow);

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  let dialog = await screen.findByRole("dialog", { name: "Save view" });
  expect(within(dialog).getByLabelText("Name")).toHaveValue(""); // nothing open yet
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Owners" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), slow);

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  dialog = await screen.findByRole("dialog", { name: "Save view" });
  expect(within(dialog).getByLabelText("Name")).toHaveValue("Owners");
  expect(within(dialog).getByText(/Updates this saved view/)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
  await waitFor(() => expect(bigNumber()).toBe(everyone), slow);
  expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull();
});

test("export history: open a past export's view and show its file", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const everyone = bigNumber(); // earlier tests' opt-outs stay in the mock
  const box = screen.getByRole("combobox", { name: "Describe who you're looking for" });
  fireEvent.change(box, { target: { value: "homeowner" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Homeowner/ }, slow));
  await waitFor(() => expect(bigNumber()).toBeLessThan(everyone), slow);
  const owners = bigNumber();
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  const dialog = await screen.findByRole("dialog", {}, slow);
  fireEvent.click(within(dialog).getAllByRole("button", { name: /^Export/ }).at(-1)!);
  await screen.findByText(/not encrypted/i, {}, slow);
  fireEvent.click(screen.getByRole("button", { name: "Done" }));

  fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
  await waitFor(() => expect(bigNumber()).toBe(everyone), slow);
  fireEvent.click(screen.getByRole("button", { name: "Export history" }));
  const show = (await screen.findAllByRole("button", { name: /^Show .*\.csv in its folder$/ }, slow))[0]; // newest first
  fireEvent.click(show);
  await new Promise((r) => setTimeout(r, 100));
  expect(screen.queryByText(/Not in the drive's exports folder/)).toBeNull();
  fireEvent.click(screen.getAllByRole("button", { name: /^Open the view of the / })[0]);
  await screen.findByRole("heading", { name: "Build a view" }, slow);
  await waitFor(() => expect(bigNumber()).toBe(owners), slow);
});
