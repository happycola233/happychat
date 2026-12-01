CREATE TABLE `site_profiles` (
	`host` text PRIMARY KEY NOT NULL,
	`name` text,
	`icon_file` text,
	`icon_mime` text,
	`fetched_at` integer NOT NULL
);
