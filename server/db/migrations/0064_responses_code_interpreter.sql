-- 此前 Responses 的 code_interpreter 通过高级 JSON 直接启用。升级后沿用原配置，
-- 仅把已经使用该工具的模型交给会话开关管理，不替其他模型开启付费工具。
UPDATE `models`
SET `capabilities` = json_set(COALESCE(`capabilities`, '{}'), '$.code_execution', json('true')),
    `default_code_execution` = true
WHERE `kind` = 'responses'
  AND EXISTS (
    SELECT 1 FROM json_each(`models`.`hard_params`, '$.tools') AS `tool`
    WHERE `tool`.`type` = 'object'
      AND json_extract(`tool`.`value`, '$.type') = 'code_interpreter'
  );
