// Session thirteen: typo-tolerant search with the shared thesaurus, Shift multi-pick,
// "Added" marks, All filters when nothing matches, and ticking several category traits.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { editDistance, mockApi } from "./api/mock";

const slow = { timeout: 4000 };

async function unlock() {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}
const box = () => screen.getByPlaceholderText(/Describe who you're looking for/) as HTMLInputElement;
const rules = () => screen.getAllByRole("button", { name: /^Remove rule:/ });

test("edit distance, capped at the limit", () => {
  expect(editDistance("fishng", "fishing", 1)).toBe(1);
  expect(editDistance("salesforse", "salesforce", 2)).toBe(1);
  expect(editDistance("abc", "xyz", 1)).toBe(2);
  expect(editDistance("cat", "category", 2)).toBe(3);
});

test("mock search: typos and thesaurus words find the right traits", async () => {
  await mockApi.unlock("mock", "demo");
  const top = async (q: string, e: "person" | "business" = "person") => (await mockApi.searchTraits(e, q, 5, false))[0]?.label;
  expect(await top("homeownr")).toBe("Homeowner");
  expect(await top("fishng")).toBe("Fishing enthusiast");
  expect(await top("anglers")).toBe("Fishing enthusiast");
  expect(await top("salesforse", "business")).toBe("Uses Salesforce");
});

test("Shift+Enter adds and keeps the list open; added traits are marked and not added twice", async () => {
  await unlock();
  fireEvent.change(box(), { target: { value: "job level" } });
  const list = await screen.findByRole("listbox", { name: "Matching traits" }, slow);
  const first = within(list).getAllByRole("option")[0];
  fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
  await waitFor(() => expect(rules()).toHaveLength(1), slow);
  expect(screen.getByRole("listbox", { name: "Matching traits" })).toBeInTheDocument();
  await waitFor(() => expect(first).toHaveAttribute("aria-disabled", "true"));
  expect(within(first).getByText("Added")).toBeInTheDocument();
  fireEvent.mouseDown(first);
  expect(rules()).toHaveLength(1);
  fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
  await waitFor(() => expect(rules()).toHaveLength(2), slow);
});

test("no match offers All filters", async () => {
  await unlock();
  fireEvent.change(box(), { target: { value: "zzqqxx" } });
  const offer = await waitFor(() => {
    const b = screen.getAllByRole("button", { name: "All filters" }).find((x) => x.closest(".no-match"));
    expect(b).toBeTruthy();
    return b!;
  }, slow);
  expect(offer.closest(".no-match")).toHaveTextContent(/zzqqxx|No/);
  fireEvent.mouseDown(offer);
  expect(await screen.findByRole("region", { name: "All categories" }, slow)).toBeInTheDocument();
});

test("tick several category traits and add them as one any-of rule or separate rules", async () => {
  await unlock();
  fireEvent.click(screen.getByRole("button", { name: "All filters" }));
  const region = await screen.findByRole("region", { name: "All categories" }, slow);
  fireEvent.click(await within(within(region).getByRole("navigation", { name: "Categories" })).findByRole("button", { name: /^Affinities/ }, slow));
  const ticks = await within(region).findAllByRole("checkbox", { name: /^Select / }, slow);
  expect(ticks.length).toBeGreaterThan(2);
  fireEvent.click(ticks[0]);
  const bar = within(region).getByRole("group", { name: "Selected traits" });
  expect(within(bar).getByRole("button", { name: "Add as one rule (any of)" })).toBeDisabled();
  fireEvent.click(ticks[1]);
  fireEvent.click(within(bar).getByRole("button", { name: "Add as one rule (any of)" }));
  await waitFor(() => expect(rules()).toHaveLength(1), slow);
  expect(within(region).queryByRole("group", { name: "Selected traits" })).toBeNull();
  expect(within(region).getAllByText("Added")).toHaveLength(2);
  const left = within(region).getAllByRole("checkbox", { name: /^Select / }).filter((c) => !(c as HTMLInputElement).disabled);
  expect(left.length).toBeGreaterThan(0);
  left.forEach((c) => fireEvent.click(c));
  fireEvent.click(within(region).getByRole("button", { name: "Add as separate rules (all of)" }));
  await waitFor(() => expect(rules()).toHaveLength(1 + left.length), slow);
});

test("ticks are cleared when the record type changes", async () => {
  await unlock();
  fireEvent.click(screen.getByRole("button", { name: "All filters" }));
  let region = await screen.findByRole("region", { name: "All categories" }, slow);
  fireEvent.click(await within(within(region).getByRole("navigation", { name: "Categories" })).findByRole("button", { name: /^Affinities/ }, slow));
  const ticks = await within(region).findAllByRole("checkbox", { name: /^Select / }, slow);
  fireEvent.click(ticks[0]); fireEvent.click(ticks[1]);
  expect(within(region).getByRole("group", { name: "Selected traits" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Businesses" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "Selected traits" })).toBeNull(), slow);
  region = screen.getByRole("region", { name: "All categories" });
  await within(region).findAllByRole("checkbox", { name: /^Select / }, slow);
  expect(within(region).queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
});
