ALTER TABLE `local_tool_definitions` ADD `previous_definition` text;--> statement-breakpoint
ALTER TABLE `local_tool_definitions` ADD `pending_definition` text;--> statement-breakpoint
ALTER TABLE `local_tool_definitions` ADD `definition_changed_at` integer;--> statement-breakpoint
ALTER TABLE `local_tool_definitions` ADD `is_available` integer DEFAULT true NOT NULL;