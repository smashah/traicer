CREATE TABLE `chosen_words` (
	`chat_key` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`word` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chosen_words_unique` ON `chosen_words` (`chat_key`,`word`);--> statement-breakpoint
CREATE TABLE `found_chats` (
	`chat_key` text PRIMARY KEY NOT NULL,
	`checked_at` integer,
	`choice` text,
	`ended_at` integer NOT NULL,
	`failure_code` text,
	`file_modified_at` integer NOT NULL,
	`location` text NOT NULL,
	`message_count` integer,
	`project` text,
	`removed_json` text,
	`save_state` text,
	`seen_at` integer NOT NULL,
	`size_bytes` integer NOT NULL,
	`source` text NOT NULL,
	`started_at` integer NOT NULL,
	`trace_id` text,
	`warnings_json` text
);
--> statement-breakpoint
CREATE INDEX `found_chats_project_idx` ON `found_chats` (`project`,`ended_at`);--> statement-breakpoint
CREATE INDEX `found_chats_ended_idx` ON `found_chats` (`ended_at`);--> statement-breakpoint
CREATE INDEX `found_chats_location_idx` ON `found_chats` (`source`,`location`);--> statement-breakpoint
CREATE INDEX `found_chats_save_idx` ON `found_chats` (`save_state`);--> statement-breakpoint
ALTER TABLE `trace_lifecycle` ADD `chat_key` text;--> statement-breakpoint
ALTER TABLE `trace_lifecycle` ADD `provenance` text DEFAULT 'provider_exchange' NOT NULL;--> statement-breakpoint
CREATE INDEX `trace_lifecycle_chat_key_idx` ON `trace_lifecycle` (`chat_key`);