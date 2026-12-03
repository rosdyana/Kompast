CREATE TABLE "issue_comment_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"comment_id" text NOT NULL,
	"body_json" jsonb NOT NULL,
	"edited_by_id" text NOT NULL,
	"origin" text DEFAULT 'user' NOT NULL,
	"origin_client" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_comment_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"comment_id" text NOT NULL,
	"body_json" jsonb NOT NULL,
	"edited_by_id" text NOT NULL,
	"origin" text DEFAULT 'user' NOT NULL,
	"origin_client" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_comment" ADD COLUMN "edited_at" timestamp;--> statement-breakpoint
ALTER TABLE "page_comment" ADD COLUMN "origin" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "page_comment" ADD COLUMN "origin_client" text;--> statement-breakpoint
ALTER TABLE "page_comment" ADD COLUMN "edited_at" timestamp;--> statement-breakpoint
ALTER TABLE "issue_comment_revision" ADD CONSTRAINT "issue_comment_revision_comment_id_issue_comment_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."issue_comment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_comment_revision" ADD CONSTRAINT "issue_comment_revision_edited_by_id_user_id_fk" FOREIGN KEY ("edited_by_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_comment_revision" ADD CONSTRAINT "page_comment_revision_comment_id_page_comment_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."page_comment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_comment_revision" ADD CONSTRAINT "page_comment_revision_edited_by_id_user_id_fk" FOREIGN KEY ("edited_by_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_comment_revision_comment_idx" ON "issue_comment_revision" USING btree ("comment_id");--> statement-breakpoint
CREATE INDEX "page_comment_revision_comment_idx" ON "page_comment_revision" USING btree ("comment_id");