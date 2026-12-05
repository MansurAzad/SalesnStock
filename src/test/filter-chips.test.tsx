import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FilterChips, type FilterChip } from "@/components/FilterChips";

const removeStatus = vi.fn();
const removeBranch = vi.fn();
const chips: FilterChip[] = [
  { key: "status", label: "Status: Unpaid", onRemove: removeStatus },
  { key: "branch", label: "Branch: Konabari", onRemove: removeBranch },
];

describe("FilterChips", () => {
  it("renders each active filter as a chip with a remove button", () => {
    render(<FilterChips chips={chips} onClearAll={vi.fn()} />);
    expect(screen.getByText("Status: Unpaid")).toBeInTheDocument();
    expect(screen.getByText("Branch: Konabari")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Remove filter: Status: Unpaid/ }),
    ).toBeInTheDocument();
  });

  it("calls only that chip's onRemove when its × is clicked", () => {
    render(<FilterChips chips={chips} onClearAll={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Remove filter: Branch: Konabari/ }));
    expect(removeBranch).toHaveBeenCalledTimes(1);
    expect(removeStatus).not.toHaveBeenCalled();
  });

  it("calls onClearAll from the Clear all button", () => {
    const onClearAll = vi.fn();
    render(<FilterChips chips={chips} onClearAll={onClearAll} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(onClearAll).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when there are no active filters", () => {
    const { container } = render(<FilterChips chips={[]} onClearAll={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
