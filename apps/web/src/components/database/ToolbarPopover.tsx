import { type ReactNode, type RefObject } from "react";
import { Popover } from "@kompast/ui/Popover";

const NESTED = '[role="listbox"],[role="menu"],[role="dialog"]';

/** Clicks inside a picker or dialog opened from the panel are not "outside" the panel. */
const nestedRef = {
  current: { contains: (node: Node | null) => !!(node as Element | null)?.closest?.(NESTED) },
} as unknown as RefObject<HTMLElement | null>;
const ignore = [nestedRef];

/** Another overlay (a picker, a dialog) is open on top of a toolbar panel. */
function nestedOverlayOpen(): boolean {
  return Array.from(document.querySelectorAll(NESTED)).some((el) => !el.closest(".kp-db-panel"));
}

/**
 * Popover for the toolbar's Filter / Sort / Properties panels. These hold pickers of their own (portaled), so a click
 * in one must not close the panel, and Escape closes the topmost overlay first.
 */
export function ToolbarPopover({
  open,
  onClose,
  anchorRef,
  width = 360,
  ariaLabel,
  children,
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  width?: number;
  ariaLabel: string;
  children: ReactNode;
}) {
  return (
    <Popover
      open={open}
      onClose={() => {
        if (nestedOverlayOpen()) return;
        onClose();
      }}
      anchorRef={anchorRef}
      width={width}
      ariaLabel={ariaLabel}
      className="kp-db-panel max-w-[calc(100vw-16px)]"
      ignoreRefs={ignore}
    >
      {children}
    </Popover>
  );
}
