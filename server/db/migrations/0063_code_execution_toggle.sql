ALTER TABLE `models` ADD `default_code_execution` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- 代码执行此前随高级 JSON 始终下发：已配置沙箱工具的 Anthropic / Gemini 模型开启能力与默认开关，保持升级前的行为。
UPDATE `models`
SET `capabilities` = json_set(COALESCE(`capabilities`, '{}'), '$.code_execution', json('true')),
  `default_code_execution` = true
WHERE `kind` IN ('anthropic', 'gemini')
  AND EXISTS (
    SELECT 1 FROM json_each(`models`.`hard_params`, '$.tools') AS `tool`
    WHERE `tool`.`type` = 'object'
      AND json_extract(`tool`.`value`, '$.type') LIKE 'code_execution%'
  );
