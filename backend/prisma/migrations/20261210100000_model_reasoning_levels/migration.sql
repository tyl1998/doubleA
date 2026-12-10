-- P1-27a：模型的思考档位能力与默认档位。
--
-- 为什么要按模型声明：平台原先只有 `supports_reasoning` 布尔开关，力度写死
-- （OpenAI 兼容 / Responses 走 `medium`，Anthropic 走 `budget_tokens=2048`）。
-- 但不同模型/协议能接受的力度不同（MiMo / OpenCSG `deepseek-v4*` 的私有 `thinking`
-- 只有 enabled/disabled），平台拍一个全局档位只会在部分上游上变成无效参数。
--
-- 语义：
--   · `reasoning_levels` = 该模型支持的档位子集；空数组 = 只支持开/关；
--   · `reasoning_effort` = 默认档位，必须属于该子集；NULL = 未指定（按既有行为归一）。
--   · `OFF` 不进这两个列 —— 它由 `supports_reasoning` 表达。
--
-- ⚠️ 刻意**不回填**存量行：`reasoning_levels` 全为 `[]`、`reasoning_effort` 全为 NULL，
-- 存量模型行为与今天逐字一致（OpenAI/Responses 仍 `medium`、Anthropic 仍 `2048`）。
CREATE TYPE "reasoning_level" AS ENUM ('MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH', 'MAX');

ALTER TABLE "models"
  ADD COLUMN "reasoning_levels" "reasoning_level"[] NOT NULL DEFAULT ARRAY[]::"reasoning_level"[],
  ADD COLUMN "reasoning_effort" "reasoning_level";
