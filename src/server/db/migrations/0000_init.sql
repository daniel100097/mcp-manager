CREATE TABLE `activity_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`source` text NOT NULL,
	`machine_id` integer,
	`machine_name` text,
	`machine_token_id` integer,
	`project_id` integer,
	`project_key` text,
	`agent_slug` text,
	`agent_raw` text,
	`mcp_method` text NOT NULL,
	`target_kind` text,
	`mcp_server_id` integer,
	`server_slug` text,
	`custom_tool_id` integer,
	`tool_name` text,
	`status` text NOT NULL,
	`request_summary` text,
	`response_summary` text,
	`console_output` text,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`client_ip` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `activity_logs_user_created` ON `activity_logs` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `activity_logs_user_status` ON `activity_logs` (`user_id`,`status`);--> statement-breakpoint
CREATE TABLE `credentials` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`kind` text NOT NULL,
	`allowed_hosts` text DEFAULT '[]' NOT NULL,
	`secret_payload` text NOT NULL,
	`oauth_status` text,
	`oauth_expires_at` integer,
	`last_refreshed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `credentials_id_user` ON `credentials` (`id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `credentials_user_slug` ON `credentials` (`user_id`,`slug`);--> statement-breakpoint
CREATE TABLE `custom_tool_credentials` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`custom_tool_id` integer NOT NULL,
	`credential_id` integer NOT NULL,
	`alias` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`custom_tool_id`,`user_id`) REFERENCES `custom_tools`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`,`user_id`) REFERENCES `credentials`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `custom_tool_credentials_tool_alias` ON `custom_tool_credentials` (`custom_tool_id`,`alias`);--> statement-breakpoint
CREATE TABLE `custom_tools` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`tool_prefix` text DEFAULT '' NOT NULL,
	`exposed_name` text NOT NULL,
	`description` text NOT NULL,
	`input_schema` text NOT NULL,
	`code` text NOT NULL,
	`allowed_hosts` text DEFAULT '[]' NOT NULL,
	`timeout_ms` integer DEFAULT 15000 NOT NULL,
	`memory_limit_mb` integer DEFAULT 16 NOT NULL,
	`is_enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `custom_tools_id_user` ON `custom_tools` (`id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `custom_tools_user_slug` ON `custom_tools` (`user_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `custom_tools_user_exposed` ON `custom_tools` (`user_id`,`exposed_name`);--> statement-breakpoint
CREATE TABLE `machine_tokens` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`machine_id` integer NOT NULL,
	`name` text NOT NULL,
	`token_prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`secret` text,
	`bound_agent_slug` text,
	`bound_project_id` integer,
	`last_used_at` integer,
	`last_used_ip` text,
	`expires_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`,`user_id`) REFERENCES `machines`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bound_project_id`,`user_id`) REFERENCES `projects`(`id`,`user_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_tokens_tokenHash_unique` ON `machine_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `machine_tokens_user` ON `machine_tokens` (`user_id`);--> statement-breakpoint
CREATE INDEX `machine_tokens_machine` ON `machine_tokens` (`machine_id`);--> statement-breakpoint
CREATE TABLE `machines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text,
	`allow_project_auto_discovery` integer DEFAULT true NOT NULL,
	`is_enabled` integer DEFAULT true NOT NULL,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machines_id_user` ON `machines` (`id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `machines_user_slug` ON `machines` (`user_id`,`slug`);--> statement-breakpoint
CREATE TABLE `mcp_assignments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`mcp_server_id` integer,
	`custom_tool_id` integer,
	`machine_id` integer,
	`project_id` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`,`user_id`) REFERENCES `mcp_servers`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`custom_tool_id`,`user_id`) REFERENCES `custom_tools`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`,`user_id`) REFERENCES `machines`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`user_id`) REFERENCES `projects`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "mcp_assignments_target_xor" CHECK(("mcp_assignments"."mcp_server_id" IS NULL) != ("mcp_assignments"."custom_tool_id" IS NULL)),
	CONSTRAINT "mcp_assignments_scope_xor" CHECK(("mcp_assignments"."machine_id" IS NULL) != ("mcp_assignments"."project_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_assignments_machine_server` ON `mcp_assignments` (`machine_id`,`mcp_server_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_assignments_machine_custom` ON `mcp_assignments` (`machine_id`,`custom_tool_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_assignments_project_server` ON `mcp_assignments` (`project_id`,`mcp_server_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_assignments_project_custom` ON `mcp_assignments` (`project_id`,`custom_tool_id`);--> statement-breakpoint
CREATE INDEX `mcp_assignments_user` ON `mcp_assignments` (`user_id`);--> statement-breakpoint
CREATE TABLE `mcp_servers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`tool_prefix` text DEFAULT '' NOT NULL,
	`endpoint_url` text DEFAULT '' NOT NULL,
	`transport_mode` text DEFAULT 'streamable_http' NOT NULL,
	`detected_protocol_version` text,
	`auth_mode` text DEFAULT 'none' NOT NULL,
	`credential_id` integer,
	`auth_injection_config` text DEFAULT '{}' NOT NULL,
	`oauth_config` text,
	`oauth_client_secret` text,
	`local_config` text,
	`share_mode` text DEFAULT 'off' NOT NULL,
	`linked_server_id` integer,
	`is_enabled` integer DEFAULT true NOT NULL,
	`default_new_tools_mode` text DEFAULT 'enable_all' NOT NULL,
	`sync_status` text DEFAULT 'pending' NOT NULL,
	`last_synced_at` integer,
	`last_sync_error` text,
	`timeout_ms` integer DEFAULT 30000 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`,`user_id`) REFERENCES `credentials`(`id`,`user_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`linked_server_id`) REFERENCES `mcp_servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_servers_id_user` ON `mcp_servers` (`id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_servers_user_slug` ON `mcp_servers` (`user_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_servers_user_linked` ON `mcp_servers` (`user_id`,`linked_server_id`);--> statement-breakpoint
CREATE TABLE `mcp_tools` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`mcp_server_id` integer NOT NULL,
	`upstream_name` text NOT NULL,
	`exposed_name` text NOT NULL,
	`raw_definition` text NOT NULL,
	`is_enabled` integer DEFAULT true NOT NULL,
	`is_removed_upstream` integer DEFAULT false NOT NULL,
	`last_seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`,`user_id`) REFERENCES `mcp_servers`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_tools_id_user` ON `mcp_tools` (`id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_tools_server_upstream` ON `mcp_tools` (`mcp_server_id`,`upstream_name`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_tools_user_exposed` ON `mcp_tools` (`user_id`,`exposed_name`);--> statement-breakpoint
CREATE TABLE `oauth_flows` (
	`state` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`user_id` integer,
	`mcp_server_id` integer,
	`payload` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`machine_id` integer NOT NULL,
	`project_key` text NOT NULL,
	`name` text NOT NULL,
	`path_hint` text,
	`auto_discovered` integer DEFAULT false NOT NULL,
	`first_seen_at` integer,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`,`user_id`) REFERENCES `machines`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_id_user` ON `projects` (`id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `projects_machine_key` ON `projects` (`machine_id`,`project_key`);--> statement-breakpoint
CREATE INDEX `projects_user` ON `projects` (`user_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id_hash` text PRIMARY KEY NOT NULL,
	`user_id` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sessions_user` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `staged_uploads` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_id` text NOT NULL,
	`ticket_hash` text,
	`user_id` integer NOT NULL,
	`machine_id` integer,
	`filename` text NOT NULL,
	`mime_type` text NOT NULL,
	`reserved_size_bytes` integer NOT NULL,
	`actual_size_bytes` integer,
	`storage_path` text,
	`sha256` text,
	`status` text NOT NULL,
	`upload_expires_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`,`user_id`) REFERENCES `machines`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `staged_uploads_publicId_unique` ON `staged_uploads` (`public_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `staged_uploads_ticketHash_unique` ON `staged_uploads` (`ticket_hash`);--> statement-breakpoint
CREATE INDEX `staged_uploads_user_status` ON `staged_uploads` (`user_id`,`status`);--> statement-breakpoint
CREATE INDEX `staged_uploads_expires` ON `staged_uploads` (`expires_at`);--> statement-breakpoint
CREATE TABLE `user_identities` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`provider` text NOT NULL,
	`provider_subject` text NOT NULL,
	`provider_email` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_identities_provider_subject` ON `user_identities` (`provider`,`provider_subject`);--> statement-breakpoint
CREATE INDEX `user_identities_user` ON `user_identities` (`user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified_at` integer,
	`password_hash` text,
	`gateway_paused` integer DEFAULT false NOT NULL,
	`agent_management_enabled` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);