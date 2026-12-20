CREATE TABLE `mcp_catalogs` (
	`mcp_server_id` integer PRIMARY KEY NOT NULL,
	`user_id` integer NOT NULL,
	`prompts` text NOT NULL,
	`resources` text NOT NULL,
	`templates` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`,`user_id`) REFERENCES `mcp_servers`(`id`,`user_id`) ON UPDATE no action ON DELETE cascade
);
