-- 时光留声机 · RDS(MySQL) 表结构
-- 用法：mysql -h <host> -u <user> -p -D time_radio < sql/schema.sql
--       或 mysql -h <host> -u <user> -p < sql/schema.sql（下面两行会建库并切库）
--
-- 可重复执行：所有语句都是 IF NOT EXISTS / ON DUPLICATE KEY，重复跑不改已有数据。
-- 如果账号没有建库权限，先手动建库，再把前两行注释掉，用 -D 指定库名执行。
--
-- 这两张表只存元数据，音频本体在 Redis / 本地 .tts-cache，不进数据库。

CREATE DATABASE IF NOT EXISTS time_radio
  DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;
USE time_radio;

-- 一期节目一行。每点一次「重新生成」就是新的一行，行数随期次增长。
CREATE TABLE IF NOT EXISTS episodes (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  plan_no        INT             NOT NULL DEFAULT 0 COMMENT '调度器代次（reset 时 +1）',
  year           INT             NOT NULL DEFAULT 0 COMMENT '年份，如 1962',
  provider       VARCHAR(32)     NOT NULL DEFAULT '' COMMENT '文本来源 provider（mock / openai）',
  total_segments INT             NOT NULL DEFAULT 0,
  total_dur      DECIMAL(9,1)    NOT NULL DEFAULT 0 COMMENT '预计总时长（秒）',
  started_at     DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_year_started (year, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节目期次';

-- 一期里的每个段一行，按 (episode_id, idx) 唯一。
-- archive / music 在规划成功时就写入；live 先写骨架，合成完成后再落 engine/cached/synth_ms。
CREATE TABLE IF NOT EXISTS segments (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  episode_id  BIGINT UNSIGNED NOT NULL,
  idx         INT             NOT NULL COMMENT '段序，从 0 开始',
  type        VARCHAR(16)     NOT NULL COMMENT 'archive / music / live / family',
  name        VARCHAR(64)     NOT NULL DEFAULT '',
  chars       INT             NOT NULL DEFAULT 0 COMMENT 'live 段文本字数',
  dur         DECIMAL(9,1)    NOT NULL DEFAULT 0 COMMENT '时长（秒）',
  engine      VARCHAR(16)     NOT NULL DEFAULT '' COMMENT '实际生效引擎：huawei / tencent / edge / pool',
  cached      TINYINT(1)      NOT NULL DEFAULT 0 COMMENT '1 = 命中缓存（本地或 Redis）',
  synth_ms    INT             NOT NULL DEFAULT 0,
  tries       INT             NOT NULL DEFAULT 0,
  is_fallback TINYINT(1)      NOT NULL DEFAULT 0 COMMENT '1 = 合成失败改播兜底段',
  created_at  DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_ep_idx (episode_id, idx),
  KEY idx_engine_cached (engine, cached)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='段落元数据';