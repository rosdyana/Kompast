CREATE TABLE "database_property" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"database_page_id" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rank" text COLLATE "C" NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "database_view" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"database_page_id" text NOT NULL,
	"name" text NOT NULL,
	"layout" text DEFAULT 'table' NOT NULL,
	"config" jsonb NOT NULL,
	"rank" text COLLATE "C" NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "database_view_personal" (
	"view_id" text NOT NULL,
	"user_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"config" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "database_view_personal_view_id_user_id_pk" PRIMARY KEY("view_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "page_property_value" (
	"page_id" text NOT NULL,
	"property_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"text_value" text,
	"number_value" double precision,
	"date_start" timestamp with time zone,
	"date_end" timestamp with time zone,
	"bool_value" boolean,
	"ids" text[],
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "page_property_value_page_id_property_id_pk" PRIMARY KEY("page_id","property_id")
);
--> statement-breakpoint
ALTER TABLE "database_property" ADD CONSTRAINT "database_property_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_property" ADD CONSTRAINT "database_property_database_page_id_page_id_fk" FOREIGN KEY ("database_page_id") REFERENCES "public"."page"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_view" ADD CONSTRAINT "database_view_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_view" ADD CONSTRAINT "database_view_database_page_id_page_id_fk" FOREIGN KEY ("database_page_id") REFERENCES "public"."page"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_view" ADD CONSTRAINT "database_view_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_view_personal" ADD CONSTRAINT "database_view_personal_view_id_database_view_id_fk" FOREIGN KEY ("view_id") REFERENCES "public"."database_view"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_view_personal" ADD CONSTRAINT "database_view_personal_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_view_personal" ADD CONSTRAINT "database_view_personal_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_property_value" ADD CONSTRAINT "page_property_value_page_id_page_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."page"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_property_value" ADD CONSTRAINT "page_property_value_property_id_database_property_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."database_property"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_property_value" ADD CONSTRAINT "page_property_value_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "database_property_page_idx" ON "database_property" USING btree ("database_page_id");--> statement-breakpoint
CREATE INDEX "database_view_page_idx" ON "database_view" USING btree ("database_page_id");--> statement-breakpoint
CREATE INDEX "page_property_value_number_idx" ON "page_property_value" USING btree ("property_id","number_value");--> statement-breakpoint
CREATE INDEX "page_property_value_date_idx" ON "page_property_value" USING btree ("property_id","date_start");--> statement-breakpoint
CREATE INDEX "page_property_value_text_idx" ON "page_property_value" USING btree ("property_id","text_value");--> statement-breakpoint
CREATE INDEX "page_property_value_ids_idx" ON "page_property_value" USING gin ("ids");