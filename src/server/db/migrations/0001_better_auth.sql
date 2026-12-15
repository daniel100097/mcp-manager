CREATE TABLE `auth_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`token` text NOT NULL,
	`user_id` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `auth_sessions_token_unique` ON `auth_sessions` (`token`);--> statement-breakpoint
CREATE INDEX `auth_sessions_user` ON `auth_sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `auth_verifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `auth_verifications_identifier` ON `auth_verifications` (`identifier`);--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `password` text;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `access_token` text;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `refresh_token` text;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `id_token` text;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `access_token_expires_at` integer;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `refresh_token_expires_at` integer;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `scope` text;--> statement-breakpoint
ALTER TABLE `user_identities` ADD `updated_at` integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE `users` ADD `email_verified` integer GENERATED ALWAYS AS (email_verified_at IS NOT NULL) VIRTUAL;--> statement-breakpoint
ALTER TABLE `users` ADD `image` text;--> statement-breakpoint
UPDATE user_identities SET updated_at = created_at;--> statement-breakpoint
INSERT INTO user_identities (user_id, provider, provider_subject, password, created_at, updated_at)
SELECT id, 'credential', CAST(id AS TEXT), password_hash, created_at, updated_at FROM users WHERE password_hash IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `users` DROP COLUMN `password_hash`;