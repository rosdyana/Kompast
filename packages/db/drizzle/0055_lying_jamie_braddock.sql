ALTER TABLE "project" ADD COLUMN "sprint_docs_parent_page_id" text;--> statement-breakpoint
ALTER TABLE "page" ADD COLUMN "sprint_doc_project_id" text;--> statement-breakpoint
ALTER TABLE "page" ADD CONSTRAINT "page_sprint_doc_project_id_project_id_fk" FOREIGN KEY ("sprint_doc_project_id") REFERENCES "public"."project"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_sprint_doc_project_idx" ON "page" USING btree ("sprint_doc_project_id");--> statement-breakpoint
UPDATE "page" SET "sprint_doc_project_id" = "board"."project_id" FROM "sprint" INNER JOIN "board" ON "board"."id" = "sprint"."board_id" WHERE ("page"."sprint_id" = "sprint"."id" OR "page"."id" = "sprint"."retro_page_id");
