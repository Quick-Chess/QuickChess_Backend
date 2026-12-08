CREATE TYPE "public"."color" AS ENUM('white', 'black');--> statement-breakpoint
CREATE TYPE "public"."game_end_reason" AS ENUM('checkmate', 'resignation', 'timeout', 'no_first_move', 'abandoned', 'disconnected', 'stalemate', 'insufficient_material', 'threefold_repetition', 'fifty_move_rule', 'draw_agreed');--> statement-breakpoint
CREATE TYPE "public"."player_kind" AS ENUM('guest', 'user');--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" text NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username"),
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "games" (
	"id" text PRIMARY KEY NOT NULL,
	"white_user_id" uuid,
	"white_name" text NOT NULL,
	"white_kind" "player_kind" NOT NULL,
	"black_user_id" uuid,
	"black_name" text NOT NULL,
	"black_kind" "player_kind" NOT NULL,
	"winner" "color",
	"end_reason" "game_end_reason" NOT NULL,
	"initial_ms" integer NOT NULL,
	"increment_ms" integer NOT NULL,
	"white_ms_left" integer NOT NULL,
	"black_ms_left" integer NOT NULL,
	"final_fen" text NOT NULL,
	"move_count" integer NOT NULL,
	"rematch_of" text,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "moves" (
	"game_id" text NOT NULL,
	"ply" integer NOT NULL,
	"color" "color" NOT NULL,
	"from_square" text NOT NULL,
	"to_square" text NOT NULL,
	"promotion" text,
	"san" text NOT NULL,
	"clock_ms_left" integer NOT NULL,
	CONSTRAINT "moves_game_id_ply_pk" PRIMARY KEY("game_id","ply")
);
--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_white_user_id_users_id_fk" FOREIGN KEY ("white_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_black_user_id_users_id_fk" FOREIGN KEY ("black_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_rematch_of_games_id_fk" FOREIGN KEY ("rematch_of") REFERENCES "public"."games"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moves" ADD CONSTRAINT "moves_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "games_white_user_id_idx" ON "games" USING btree ("white_user_id");--> statement-breakpoint
CREATE INDEX "games_black_user_id_idx" ON "games" USING btree ("black_user_id");