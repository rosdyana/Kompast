import { createContext, useContext } from "react";
import { useRouter } from "@tanstack/react-router";
import { SideMenuExtension } from "@blocknote/core/extensions";
import {
  BlockColorsItem,
  DragHandleMenu,
  RemoveBlockItem,
  SideMenu,
  TableColumnHeaderItem,
  TableRowHeaderItem,
  useBlockNoteEditor,
  useComponentsContext,
  useExtensionState,
} from "@blocknote/react";
import { useTranslation } from "@kompast/i18n";
import { useToast } from "@kompast/ui/Toast";
import { convertTableToDatabaseFn } from "@/lib/server-fns/databases";
import { archivePageFn } from "@/lib/server-fns/pages";
import { useBlockNoteDictionary } from "@/lib/blocknote-dictionary";
import { tableBlockToRows } from "./table-cells";

/** What the block menu needs to know about the page being edited. */
export const DocEditorContext = createContext<{ pageId: string; canEdit: boolean }>({ pageId: "", canEdit: false });

function ConvertTableItem() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const { pageId, canEdit } = useContext(DocEditorContext);
  const { t } = useTranslation(["docs", "common"]);
  const toast = useToast();
  const router = useRouter();
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });

  if (!canEdit || !block || block.type !== "table") return null;

  async function convert() {
    const rows = tableBlockToRows(block as { type?: string; content?: unknown });
    if (!rows) return;
    try {
      const res = await convertTableToDatabaseFn({ data: { pageId, rows } });
      // One replaceBlocks = one editor transaction, so a single undo brings the table back. If the table was
      // deleted while the request ran, the database still exists (under this page) and is not inserted twice.
      let insertedId: string | null = null;
      if (editor.getBlock(block!.id)) {
        const { insertedBlocks } = editor.replaceBlocks([block!.id], [{ type: "databaseView", props: { databasePageId: res.databasePageId, viewId: res.viewId } }]);
        insertedId = insertedBlocks[0]?.id ?? null;
      }
      void router.invalidate(); // the new database is a child page: refresh the sidebar tree
      // Cmd+Z restores the table but leaves the new database behind; the toast's Undo does both.
      const { id: _id, ...original } = block as unknown as { id: string } & Record<string, unknown>;
      toast.show({
        title: t("docs:convertTable.done", { count: res.rowCount }),
        description: t("docs:convertTable.hint"),
        durationMs: 12_000,
        action: {
          label: t("docs:convertTable.undo"),
          onClick: () => {
            void (async () => {
              try {
                if (insertedId && editor.getBlock(insertedId)) editor.replaceBlocks([insertedId], [original as never]);
                await archivePageFn({ data: res.databasePageId });
                void router.invalidate();
              } catch (err) {
                toast.show({ tone: "error", title: t("docs:convertTable.undoFailed"), description: err instanceof Error ? err.message : undefined });
              }
            })();
          },
        },
      });
    } catch (err) {
      toast.show({ tone: "error", title: t("docs:convertTable.failed"), description: err instanceof Error ? err.message : undefined });
    }
  }

  return (
    <Components.Generic.Menu.Item className="bn-menu-item" onClick={() => void convert()}>
      {t("docs:convertTable.menuItem")}
    </Components.Generic.Menu.Item>
  );
}

/** BlockNote's default block menu plus "Convert to database" on table blocks. */
function KompastDragHandleMenu() {
  const { dictionary } = useBlockNoteDictionary();
  const dict = dictionary.drag_handle;
  return (
    <DragHandleMenu>
      <RemoveBlockItem>{dict.delete_menuitem}</RemoveBlockItem>
      <BlockColorsItem>{dict.colors_menuitem}</BlockColorsItem>
      <TableRowHeaderItem>{dict.header_row_menuitem}</TableRowHeaderItem>
      <TableColumnHeaderItem>{dict.header_column_menuitem}</TableColumnHeaderItem>
      <ConvertTableItem />
    </DragHandleMenu>
  );
}

/** Side menu (add-block + drag handle) with the extended block menu. Module-level so its identity is stable across renders. */
export function KompastSideMenu() {
  return <SideMenu dragHandleMenu={KompastDragHandleMenu} />;
}
