// The loading pieces: timer text, time-left estimate, and the logo loader's known progress.
import { render, screen } from "@testing-library/react";
import { clock, remaining, SkelRows, TileLoader, Working } from "./Loading";

test("clock reads m:ss", () => {
  expect(clock(0)).toBe("0:00");
  expect(clock(9.7)).toBe("0:09");
  expect(clock(75)).toBe("1:15");
});

test("time left is only shown once there is enough to go on", () => {
  expect(remaining(10, 100, 1)).toBeNull();          // too early
  expect(remaining(0, 100, 5)).toBeNull();           // nothing done yet
  expect(remaining(100, 100, 5)).toBeNull();         // finished
  expect(remaining(50, 100, 10)).toBe("about 10 s left");
  expect(remaining(99, 100, 10)).toBe("almost done");
  expect(remaining(10, 100, 60)).toBe("about 9 min left");
});

test("the logo loader lights one ring tile per eighth of known progress", () => {
  const { container } = render(<TileLoader progress={0.5} />);
  const lit = [...container.querySelectorAll<SVGRectElement>("rect.tl-lit")].map((r) => Number(r.style.opacity));
  expect(lit).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
  expect(container.querySelector("svg")!.getAttribute("class")).toMatch(/tl-known/);
});

test("the logo loader is decorative; the status text carries the meaning", () => {
  const { container } = render(<Working title="Opening the drive" detail="A few seconds." />);
  expect(container.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
  expect(screen.getByRole("status")).toHaveTextContent(/Opening the drive/);
  expect(screen.getByRole("status")).toHaveTextContent(/0:00/);
});

test("skeleton rows are labelled for screen readers and hold no data", () => {
  render(<table><SkelRows cols={3} rows={2} label="Loading records" /></table>);
  const body = screen.getByLabelText("Loading records");
  expect(body.querySelectorAll("td")).toHaveLength(6);
  expect(body.textContent).toBe("");
});
