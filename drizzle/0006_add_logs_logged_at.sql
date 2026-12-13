ALTER TABLE "logs" ADD COLUMN "logged_at" timestamp with time zone NOT NULL;--> statement-breakpoint
CREATE INDEX "logs_logged_at_idx" ON "logs" USING btree ("logged_at");