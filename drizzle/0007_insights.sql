CREATE TABLE "insight_snapshots" (
	"taken_at" timestamp with time zone PRIMARY KEY NOT NULL,
	"online_players" integer NOT NULL,
	"players_in_games" integer NOT NULL,
	"live_games" integer NOT NULL,
	"waiting_games" integer NOT NULL,
	"connections" integer NOT NULL,
	"requests_per_minute" real NOT NULL,
	"p95_ms" integer,
	"server_error_rate" real,
	"event_loop_delay_ms" real NOT NULL,
	"memory_rss_mb" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "users_created_at_idx" ON "users" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "games_started_at_idx" ON "games" USING btree ("started_at");