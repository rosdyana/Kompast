import { Calendar, CheckSquare, ChevronDownCircle, Clock, Hash, Link2, ListChecks, Type, User } from "lucide-react";
import type { PropertyType, VirtualPropertyId } from "@kompast/core/database-view-config";

/** Small glyph for a property type, shown beside column names and in pickers. */
export function TypeIcon({ type, size = 14 }: { type: PropertyType | VirtualPropertyId; size?: number }) {
  const props = { size, strokeWidth: 1.75, className: "flex-none text-text-3", "aria-hidden": true as const };
  switch (type) {
    case "title":
    case "text":
      return <Type {...props} />;
    case "number":
      return <Hash {...props} />;
    case "select":
      return <ChevronDownCircle {...props} />;
    case "multi_select":
      return <ListChecks {...props} />;
    case "date":
      return <Calendar {...props} />;
    case "person":
    case "created_by":
      return <User {...props} />;
    case "checkbox":
      return <CheckSquare {...props} />;
    case "url":
      return <Link2 {...props} />;
    case "created_time":
    case "last_edited_time":
      return <Clock {...props} />;
  }
}
