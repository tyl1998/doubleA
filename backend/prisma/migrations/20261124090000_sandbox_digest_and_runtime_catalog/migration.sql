-- ═══════════════════════════════════════════════════════════════════════════
-- P1-25a-3 · 数据模型（沙箱制品与部署解耦 · 阶段 a 第三批）
--
-- 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（digest-only / top digest 单一口径 /
--       `sandbox_runtimes` 分桶）与 `子方案/沙箱制品与部署解耦-实施计划.md` 的 P1-25a-3。
--
-- 两部分，**都可前滚 / 可回滚**，且**不改旧路径行为**（阶段 a 出口）：
--   ① `sandboxes.image_digest`：给存量行加一列（`image` 保留 tag 仅审计）。
--      · 列可空 ⇒ 旧写入路径（`manager.ts#createSandbox` 只传 image）不受影响；
--      · 回填**不放在迁移里**：本机镜像是否带 `RepoDigest`、Docker 是否可达，迁移期都不该假设。
--        回填走 `backend/scripts/backfill-sandbox-image-digest.ts`（幂等、先干跑后落库）。
--   ② `sandbox_runtimes`：runtime 目录（DB 权威；Redis `runtime:catalog:*` 只是缓存）。
--      · 复合唯一索引 (variant, base_digest, builder_profile_digest) = 桶键；
--      · 不预置任何行（基线 runtime 由 release 写入，动态 runtime 由 builder 回传后写入）。
--
-- ⚠️ 本迁移**不动** `SANDBOX_IMAGE` 的任何默认值、不改容器 label、不写 Redis。
-- ═══════════════════════════════════════════════════════════════════════════

-- ── ① sandboxes.image_digest ────────────────────────────────────────────
ALTER TABLE "sandboxes" ADD COLUMN "image_digest" VARCHAR(120);

-- ── ② sandbox_runtimes ──────────────────────────────────────────────────
CREATE TYPE "sandbox_runtime_status" AS ENUM ('CURRENT', 'PARTIAL', 'FAILED', 'SUPERSEDED');

CREATE TABLE "sandbox_runtimes" (
    "id" UUID NOT NULL,
    "variant" VARCHAR(200) NOT NULL,
    "base_digest" VARCHAR(120) NOT NULL,
    "builder_profile_digest" VARCHAR(200) NOT NULL,
    "digest" VARCHAR(120),
    "status" "sandbox_runtime_status" NOT NULL DEFAULT 'CURRENT',
    "platforms" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "built_by" VARCHAR(200),
    "built_at" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sandbox_runtimes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sandbox_runtimes_variant_base_digest_builder_profile_digest_key"
    ON "sandbox_runtimes"("variant", "base_digest", "builder_profile_digest");

CREATE INDEX "sandbox_runtimes_variant_base_digest_status_idx"
    ON "sandbox_runtimes"("variant", "base_digest", "status");

CREATE INDEX "sandbox_runtimes_status_idx"
    ON "sandbox_runtimes"("status");
