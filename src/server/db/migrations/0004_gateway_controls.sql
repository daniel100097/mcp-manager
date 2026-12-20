CREATE TABLE `local_tool_definitions` (
	`user_id` integer NOT NULL,
	`machine_id` integer NOT NULL,
	`mcp_tool_id` integer NOT NULL,
	`definition` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`,`user_id`) REFERENCES `machines`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_tool_id`,`user_id`) REFERENCES `mcp_tools`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `local_tool_machine` ON `local_tool_definitions` (`mcp_tool_id`,`machine_id`);--> statement-breakpoint
CREATE INDEX `local_machine_tools` ON `local_tool_definitions` (`machine_id`);--> statement-breakpoint
ALTER TABLE `activity_logs` ADD `error_kind` text;--> statement-breakpoint
ALTER TABLE `machine_tokens` ADD `rotated_at` integer;--> statement-breakpoint
ALTER TABLE `machine_tokens` ADD `bridge_version` text;--> statement-breakpoint
ALTER TABLE `mcp_servers` ADD `agent_hint` text;--> statement-breakpoint
ALTER TABLE `mcp_servers` ADD `hold_changes` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_servers` ADD `offer_prompts` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_servers` ADD `offer_resources` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_tools` ADD `previous_definition` text;--> statement-breakpoint
ALTER TABLE `mcp_tools` ADD `pending_definition` text;--> statement-breakpoint
ALTER TABLE `mcp_tools` ADD `definition_changed_at` integer;