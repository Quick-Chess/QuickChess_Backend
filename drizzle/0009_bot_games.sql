ALTER TYPE "public"."game_end_reason" ADD VALUE 'aborted';--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "bot_color" "color";--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "bot_level" smallint;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "bot_elo" smallint;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "bot_movetime_ms" integer;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "engine_version" text;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "bot_character_id" text;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "takeback_count" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "hints_used" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "hint_plies" smallint[] DEFAULT '{}'::smallint[] NOT NULL;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "assisted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_bot_columns_check" CHECK ("games"."bot_color" is not null or ("games"."bot_level" is null and "games"."bot_elo" is null and "games"."bot_movetime_ms" is null and "games"."engine_version" is null and "games"."bot_character_id" is null));--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_bot_seat_check" CHECK ("games"."bot_color" is null or ("games"."bot_color" = 'white' and "games"."white_user_id" is null) or ("games"."bot_color" = 'black' and "games"."black_user_id" is null));