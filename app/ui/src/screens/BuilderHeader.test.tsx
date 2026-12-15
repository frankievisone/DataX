import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BuilderHeader } from "./Builder";
import { emptyBuilder } from "../state";

describe("BuilderHeader", () => {
  it("shows People at businesses only when the drive links people to employers", () => {
    const noop = () => {};
    const { rerender } = render(<BuilderHeader state={emptyBuilder()} setState={noop} synthetic={false} />);
    expect(screen.getByRole("tab", { name: "People at businesses" })).toBeTruthy();
    rerender(<BuilderHeader state={emptyBuilder()} setState={noop} synthetic={false} employers={false} />);
    expect(screen.queryByRole("tab", { name: "People at businesses" })).toBeNull();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["People", "Businesses"]);
    // A saved search reopened in that mode still shows where it is.
    rerender(<BuilderHeader state={emptyBuilder("people_at_business")} setState={noop} synthetic={false} employers={false} />);
    expect(screen.getByRole("tab", { name: "People at businesses" })).toBeTruthy();
  });
});
