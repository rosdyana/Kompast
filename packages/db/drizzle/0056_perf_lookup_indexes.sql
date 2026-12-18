CREATE INDEX "member_org_user_idx" ON "member" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "issue_epic_idx" ON "issue" USING btree ("epic_id") WHERE "issue"."epic_id" is not null;--> statement-breakpoint
CREATE INDEX "issue_parent_idx" ON "issue" USING btree ("parent_id") WHERE "issue"."parent_id" is not null;--> statement-breakpoint
CREATE INDEX "issue_attachment_issue_idx" ON "issue_attachment" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "issue_comment_issue_idx" ON "issue_comment" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "issue_link_from_idx" ON "issue_link" USING btree ("from_issue_id");--> statement-breakpoint
CREATE INDEX "issue_link_to_idx" ON "issue_link" USING btree ("to_issue_id");--> statement-breakpoint
CREATE INDEX "worklog_issue_idx" ON "worklog" USING btree ("issue_id");