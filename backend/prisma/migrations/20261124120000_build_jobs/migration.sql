-- ═══════════════════════════════════════════════════════════════════════════
-- P1-25c-2 · 控制面编排（构建任务持久化）
--
-- 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.2（build_jobs 归属 / conversationId 仅审计 /
--       完整日志由控制面持久化）与实施计划 P1-25c-2。
--
-- `build_jobs` 是构建任务的**唯一权威**；Redis `build:job:{buildId}` 只是缓存视图。
-- 幂等键 = `(variant, base_digest, build_context_digest, builder_profile_digest)`，唯一索引。
--
-- 回滚：`DROP TABLE "build_jobs"; DROP TYPE "build_job_status";`
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TYPE "build_job_status" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED');

CREATE TABLE "build_jobs" (
    "id" UUID NOT NULL,
    "user_id" VARCHAR(64) NOT NULL,
    "agent_id" VARCHAR(64) NOT NULL,
    "conversation_id" VARCHAR(64),
    "origin_instance_id" VARCHAR(120),
    "variant" VARCHAR(200) NOT NULL,
    "label" VARCHAR(200) NOT NULL,
    "components" JSONB NOT NULL,
    "idempotency_key" VARCHAR(512) NOT NULL,
    "base_digest" VARCHAR(120) NOT NULL,
    "build_context_digest" VARCHAR(120) NOT NULL,
    "builder_profile_digest" VARCHAR(200) NOT NULL,
    "platforms" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "builder_id" VARCHAR(200) NOT NULL,
    "builder_job_id" VARCHAR(200),
    "status" "build_job_status" NOT NULL DEFAULT 'QUEUED',
    "phase" VARCHAR(40) NOT NULL,
    "detail" TEXT,
    "progress" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "log_tail" TEXT NOT NULL DEFAULT '',
    "error" TEXT,
    "image_digest" VARCHAR(120),
    "platforms_covered" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "partial" BOOLEAN NOT NULL DEFAULT false,
    "started_at" BIGINT,
    "finished_at" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "build_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "build_jobs_idempotency_key_key" ON "build_jobs"("idempotency_key");
CREATE INDEX "build_jobs_user_id_agent_id_idx" ON "build_jobs"("user_id", "agent_id");
CREATE INDEX "build_jobs_status_idx" ON "build_jobs"("status");
CREATE INDEX "build_jobs_builder_id_builder_job_id_idx" ON "build_jobs"("builder_id", "builder_job_id");