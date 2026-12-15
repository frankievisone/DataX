// Session ten: settings (passphrase change), export stop, and the Matches column. Own file, so
// the mock's passphrase change can't leak into App.test.tsx.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import { strength } from "./screens/Settings";

const slow = { timeout: 4000 };

async function unlock(pass = "demo") {
  render(<App />);
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: pass } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
}

async function addTrait(text: string, name: RegExp) {
  const box = screen.getByPlaceholderText(/Describe who you're looking for/);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.mouseDown(await screen.findByRole("option", { name }, slow));
}

test("matches column shows which of the view's rules each record meets", async () => {
  await unlock();
  await addTrait("homeowner", /Homeowner/);
  const table = await waitFor(() => {
    const t = screen.getAllByRole("table").find((x) => x.querySelector(".mchip"));
    expect(t).toBeTruthy();
    return t!;
  }, slow);
  expect(within(table).getByRole("columnheader", { name: "Matches" })).toBeInTheDocument();
  const chip = table.querySelector(".mchip")!;
  expect(chip.textContent).toBe("01Homeowner");
  // Not offered as a sort, and the core's hidden field never shows as a column.
  expect(within(table).queryByRole("columnheader", { name: /matched/i })).toBeNull();
});

test("count card shows how far the last change moved the count", async () => {
  await unlock();
  await waitFor(() => expect(document.querySelector(".count .big")?.textContent).toBe("4,000"), slow);
  expect(document.querySelector(".hero-meta .delta")).toBeNull();
  await addTrait("homeowner", /Homeowner/);
  const chip = await waitFor(() => {
    const d = document.querySelector(".hero-meta .delta");
    expect(d).toBeTruthy();
    return d!;
  }, slow);
  expect(chip).toHaveClass("down");
  expect(chip.textContent).toMatch(/^▾−[\d,]+ from the last change$/);
});

test("stop export keeps no file and says so; the next export runs", async () => {
  await unlock();
  await waitFor(() => expect(document.querySelector(".count .big")?.textContent).toBe("4,000"), slow);
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: /^Export 4,000 rows/ }));
  fireEvent.click(await within(dialog).findByRole("button", { name: "Stop export" }, slow));
  expect(await within(dialog).findByText("Export stopped. No file was kept.", {}, slow)).toBeInTheDocument();
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled();
  fireEvent.click(within(dialog).getByRole("button", { name: /^Export 4,000 rows/ }));
  expect(await within(dialog).findByText(/Exported 4,000 rows/, {}, { timeout: 8000 })).toBeInTheDocument();
});

test("about shows the app version and the drive", async () => {
  await unlock();
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  const about = await screen.findByRole("region", { name: "About" });
  expect(about).toHaveTextContent(/DataX\s*0\.1\.0/);
  expect(about).toHaveTextContent("/Volumes/T7/AUDIENCE");
});

test("passphrase meter", () => {
  expect(strength("").score).toBe(0);
  expect(strength("short").label).toBe("Too short");
  expect(strength("twelve chars").score).toBe(2);
  expect(strength("river candle orbit maple").label).toBe("Strong");
  expect(strength("river candle orbit maple stone lantern").label).toBe("Very strong");
});

// Last: it changes the mock's passphrase for the rest of this file.
test("settings: change the passphrase; the old one stops working", async () => {
  await unlock();
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  await screen.findByRole("heading", { name: "Settings" });
  const submit = screen.getByRole("button", { name: "Change passphrase" });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Current passphrase"), { target: { value: "not it" } });
  fireEvent.change(screen.getByLabelText("New passphrase"), { target: { value: "river candle orbit maple" } });
  expect(submit).toBeDisabled(); // the second entry doesn't match yet
  fireEvent.change(screen.getByLabelText("New passphrase again"), { target: { value: "river candle orbit maple" } });
  expect(submit).toBeEnabled();
  fireEvent.click(submit);
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent("The current passphrase is not right");
  expect(screen.getByLabelText("Current passphrase")).toHaveAttribute("aria-invalid", "true");
  fireEvent.change(screen.getByLabelText("Current passphrase"), { target: { value: "demo" } });
  fireEvent.click(submit);
  expect(await screen.findByText("Passphrase changed.", {}, slow)).toBeInTheDocument();
  expect((screen.getByLabelText("New passphrase") as HTMLInputElement).value).toBe(""); // cleared

  fireEvent.click(screen.getByRole("button", { name: "Lock now" }));
  await screen.findByLabelText("Drive", {}, slow);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(/Wrong passphrase/);
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "river candle orbit maple" } });
  fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
  await screen.findByRole("heading", { name: "Build a view" }, slow);
});
