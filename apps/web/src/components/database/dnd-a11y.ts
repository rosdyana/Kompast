import { useMemo } from "react";
import type { Announcements, ScreenReaderInstructions, UniqueIdentifier } from "@dnd-kit/core";
import { useTranslation } from "@kompast/i18n";

/**
 * Screen reader texts for a database DndContext, speaking in row titles / column names instead of dnd-kit's raw ids.
 * `labelOf` maps a draggable or droppable id to what a person would call it.
 */
export function useDndAccessibility(labelOf: (id: UniqueIdentifier) => string): { announcements: Announcements; screenReaderInstructions: ScreenReaderInstructions } {
  const { t } = useTranslation("database");
  return useMemo(
    () => {
      const name = (id: UniqueIdentifier) => labelOf(id) || t("dnd.item");
      return {
      announcements: {
        onDragStart: ({ active }) => t("dnd.start", { name: name(active.id) }),
        onDragOver: ({ active, over }) => (over ? t("dnd.over", { name: name(active.id), target: name(over.id) }) : t("dnd.overNone", { name: name(active.id) })),
        onDragEnd: ({ active, over }) => (over ? t("dnd.end", { name: name(active.id), target: name(over.id) }) : t("dnd.endNone", { name: name(active.id) })),
        onDragCancel: ({ active }) => t("dnd.cancel", { name: name(active.id) }),
      },
      screenReaderInstructions: { draggable: t("dnd.instructions") },
      };
    },
    [t, labelOf],
  );
}
