ALTER TABLE "games" ALTER COLUMN "end_reason" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."game_end_reason";--> statement-breakpoint
CREATE TYPE "public"."game_end_reason" AS ENUM('checkmate', 'resignation', 'timeout', 'no_first_move', 'disconnected', 'stalemate', 'insufficient_material', 'threefold_repetition', 'fifty_move_rule', 'draw_agreed');--> statement-breakpoint
ALTER TABLE "games" ALTER COLUMN "end_reason" SET DATA TYPE "public"."game_end_reason" USING "end_reason"::"public"."game_end_reason";