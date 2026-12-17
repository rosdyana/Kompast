import { useEffect, useRef } from "react";
import { KeyboardSensor, PointerSensor, TouchSensor, useSensor, useSensors, type KeyboardCodes } from "@dnd-kit/core";
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent, KeyboardEvent as ReactKeyboardEvent } from "react";

function isEditableTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
}

/** Mouse and pen only: touch goes through TouchSensor's press-and-hold so a swipe still scrolls the board. */
class MousePenPointerSensor extends PointerSensor {
  static override activators: typeof PointerSensor.activators = [
    {
      eventName: "onPointerDown",
      handler: (event: ReactPointerEvent, options) =>
        event.nativeEvent.pointerType !== "touch" && PointerSensor.activators[0]!.handler(event, options),
    },
  ];
}

class GuardedTouchSensor extends TouchSensor {
  static override activators: typeof TouchSensor.activators = [
    {
      eventName: "onTouchStart",
      handler: (event: ReactTouchEvent, options) =>
        !isEditableTarget(event.target) && TouchSensor.activators[0]!.handler(event, options),
    },
  ];
}

class GuardedKeyboardSensor extends KeyboardSensor {
  static override activators: typeof KeyboardSensor.activators = [
    {
      eventName: "onKeyDown",
      handler: (event: ReactKeyboardEvent, options, context) =>
        !isEditableTarget(event.target) && KeyboardSensor.activators[0]!.handler(event, options, context),
    },
  ];
}

const SPACE_ONLY: KeyboardCodes = { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] };

/**
 * Board drag sensors: mouse/pen drag after 4px; touch after a 250ms hold (so swipes scroll);
 * optional keyboard pick-up with Space (Enter stays "open"), arrows to move, Space/Enter to drop, Escape to cancel.
 */
export function useBoardSensors({ keyboard = false }: { keyboard?: boolean } = {}) {
  // All three descriptors are created unconditionally (hooks can't be conditional); useSensors drops nulls.
  const mousePen = useSensor(MousePenPointerSensor, { activationConstraint: { distance: 4 } });
  const touch = useSensor(GuardedTouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } });
  const kbd = useSensor(GuardedKeyboardSensor, { keyboardCodes: SPACE_ONLY });
  return useSensors(mousePen, touch, keyboard ? kbd : null);
}

/**
 * Releasing a pointer drag leaves a trailing native click on the dragged
 * element. dnd-kit swallows it with a document-capture stopPropagation, but a
 * cancelled-propagation click still runs its default action — so a dragged
 * <a href> would navigate. Capturing on `window` runs ahead of dnd-kit's
 * document listener and can still cancel the default. Call `arm()` from
 * onDragStart (the sensor's activation distance means that only fires for
 * a real drag); every fresh pointerdown disarms it.
 */
export function useSuppressClickAfterDrag() {
  const armed = useRef(false);
  useEffect(() => {
    function disarm() {
      armed.current = false;
    }
    function cancel(e: Event) {
      if (!armed.current) return;
      armed.current = false;
      e.preventDefault();
      e.stopPropagation();
    }
    window.addEventListener("pointerdown", disarm, true);
    window.addEventListener("click", cancel, true);
    return () => {
      window.removeEventListener("pointerdown", disarm, true);
      window.removeEventListener("click", cancel, true);
    };
  }, []);
  return { arm: () => (armed.current = true) };
}
