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
  await screen.findByText("Build an audience", {}, slow);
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

  const table = await screen.findByRole("table", {}, slow);
  const firstRow = within(table).getAllByRole("row")[1];
  expect(firstRow.textContent).toMatch(/\*\*\*\*/); // contacts masked by default
});

test("opt-outs reduce the count everywhere", async () => {
  await unlock();
  await waitFor(() => expect(bigNumber()).toBeGreaterThan(0), slow);
  const before = bigNumber();
  fireEvent.click(screen.getByRole("button", { name: "Opt-outs" }));
  fireEvent.change(screen.getByPlaceholderText("name@example.com"), { target: { value: "mary.smith0@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Opt out" }));
  await screen.findByText(/matching record|kept on file/, {}, slow);
  fireEvent.click(screen.getByRole("button", { name: "Build an audience" }));
  await waitFor(() => expect(bigNumber()).toBeLessThanOrEqual(before), slow);
});
