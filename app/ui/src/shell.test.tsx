// Desktop window guards and the crash screen.
import { fireEvent, render, screen } from "@testing-library/react";
import { CrashGuard } from "./Crash";
import { guardWindow } from "./shell";

test("the window blocks reload, print and find, and the page right-click menu, but not text boxes", () => {
  guardWindow(window);
  const key = (init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { cancelable: true, bubbles: true, ...init });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect(key({ key: "F5" })).toBe(true);
  expect(key({ key: "r", ctrlKey: true })).toBe(true);
  expect(key({ key: "p", metaKey: true })).toBe(true);
  expect(key({ key: "I", ctrlKey: true, shiftKey: true })).toBe(true);
  expect(key({ key: "k", ctrlKey: true })).toBe(false); // the app's own shortcuts still work
  expect(key({ key: "a" })).toBe(false);

  document.body.innerHTML = "<p id='p'>text</p><input id='i' />";
  const menu = (id: string) => {
    const e = new MouseEvent("contextmenu", { cancelable: true, bubbles: true });
    document.getElementById(id)!.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect(menu("p")).toBe(true);
  expect(menu("i")).toBe(false);
});

function Boom({ fail }: { fail: boolean }) {
  if (fail) throw new Error("draw failed");
  return <p>fine</p>;
}

test("a screen that fails to draw shows a plain page with a way back", () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = true;
  const { rerender } = render(<CrashGuard><Boom fail={fail} /></CrashGuard>);
  expect(screen.getByRole("alert")).toHaveTextContent("This screen stopped working");
  fail = false;
  rerender(<CrashGuard><Boom fail={fail} /></CrashGuard>);
  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(screen.getByText("fine")).toBeInTheDocument();
  quiet.mockRestore();
});
