-- P1-26a：数据模型与迁移（行为等价）—— 工作区归属键泛化（conversationId → workspaceId）+ projects 一等资源
--
-- 依据：`01` 决策 40、`05` P1-26、`06` P1-26a、设计 `子方案/连续工作空间延长.md` §三。
--
-- 本批**只做数据模型与迁移，不接运行时**：改键后当 `workspaceId == conversationId` 时读写字节 /
-- 冷备 / 索引全部与今天逐字一致（设计稿 §九「旧数据 workspaceId = conversation.id；迁移只换列名/主键，
-- 不搬字节」）。backend / host 的**服务改键**与 **host 契约 v9** 在 P1-26b 落地；本迁移先让 DB 到目标
-- 形状，`workspaces` 的物理键改到位但**不动任何宿主目录字节**。
--
-- 与 `prisma migrate diff` 生成物的**唯一差异（刻意的）**：
--   · 三张 `workspace_*` 表与 `workspaces` 主键用 **RENAME** 而非 DROP+ADD —— 只换键、保留存量行；
--   · FK / 索引用 **RENAME CONSTRAINT / ALTER INDEX** —— 终态名称与 `migrate diff` 逐字一致（保证 diff 归零）；
--   · `conversations.workspace_id` 用「加列 → 回填 → FK」而非一步 NOT NULL。
--
-- ⚠️ `conversations.workspace_id` **本批可空**（设计稿 3.7 的 NOT NULL 留给 P1-26b/c）：
--   ① 现状 `workspaces` 行是**懒创建**的（仅 Code 模式 / 触达工作区的会话才有行），大量普通会话没有
--      对应工作区行 ⇒ 无法直接 `NOT NULL + FK → workspaces`（会因"没有目标行"违约）；
--   ② 本仓纪律「不手搓 uuid7」（见 `pipeline/index/writer.ts`）⇒ 无法在 `createConversation` 里先造一个
--      `id` 再建工作区行来预置 `workspace_id`；新会话的预置与「普通会话绑项目工作区」在 b/c 一起做。
--   故此处只对**已有 `workspaces` 行**的会话回填 `workspace_id = 自身 id`（= 设计稿「旧数据 = 自身 id」），
--   其余留 NULL —— 行为与今天完全一致（读取端仍按 `conversationId` 解析，见 b）。

-- ── 0. projects（新表）────────────────────────────────────────────────────────
CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "agent_id" UUID,
    "runtime" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "projects_owner_id_created_at_idx" ON "projects"("owner_id", "created_at" DESC);
CREATE INDEX "projects_deleted_at_idx" ON "projects"("deleted_at");

ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "projects" ADD CONSTRAINT "projects_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── 1. workspaces：主键 conversation_id → id；去掉指向 conversations 的 FK；新增 project_id ──
--    FK 方向反转：旧 = workspaces.conversation_id → conversations.id（Cascade）；
--    新 = conversations.workspace_id → workspaces.id（Restrict，见第 3 步）。故先删旧 FK。
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_conversation_id_fkey";
ALTER TABLE "workspaces" RENAME COLUMN "conversation_id" TO "id";
ALTER TABLE "workspaces" ADD COLUMN "project_id" UUID;
CREATE UNIQUE INDEX "workspaces_project_id_key" ON "workspaces"("project_id");
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 2. workspace_files / workspace_claims / workspace_events：conversation_id → workspace_id（RENAME 保数据）──
ALTER TABLE "workspace_files" RENAME COLUMN "conversation_id" TO "workspace_id";
ALTER TABLE "workspace_files" RENAME CONSTRAINT "workspace_files_conversation_id_fkey" TO "workspace_files_workspace_id_fkey";
ALTER INDEX "workspace_files_conversation_id_path_idx" RENAME TO "workspace_files_workspace_id_path_idx";
ALTER INDEX "workspace_files_conversation_id_path_key" RENAME TO "workspace_files_workspace_id_path_key";

ALTER TABLE "workspace_claims" RENAME COLUMN "conversation_id" TO "workspace_id";
ALTER TABLE "workspace_claims" RENAME CONSTRAINT "workspace_claims_conversation_id_fkey" TO "workspace_claims_workspace_id_fkey";
ALTER INDEX "workspace_claims_conversation_id_expires_at_idx" RENAME TO "workspace_claims_workspace_id_expires_at_idx";
ALTER INDEX "workspace_claims_conversation_id_path_holder_key" RENAME TO "workspace_claims_workspace_id_path_holder_key";

ALTER TABLE "workspace_events" RENAME COLUMN "conversation_id" TO "workspace_id";
ALTER TABLE "workspace_events" RENAME CONSTRAINT "workspace_events_conversation_id_fkey" TO "workspace_events_workspace_id_fkey";
ALTER INDEX "workspace_events_conversation_id_at_idx" RENAME TO "workspace_events_workspace_id_at_idx";

-- ── 3. conversations.workspace_id（可空；仅有 workspaces 行的会话回填 = 自身 id）──
ALTER TABLE "conversations" ADD COLUMN "workspace_id" UUID;
UPDATE "conversations" c
   SET "workspace_id" = c."id"
 WHERE EXISTS (SELECT 1 FROM "workspaces" w WHERE w."id" = c."id");
CREATE INDEX "conversations_workspace_id_idx" ON "conversations"("workspace_id");
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 4. scheduled_tasks.project_id（可空）──
ALTER TABLE "scheduled_tasks" ADD COLUMN "project_id" UUID;
CREATE INDEX "scheduled_tasks_project_id_idx" ON "scheduled_tasks"("project_id");
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "scheduled_tasks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
