/**
 * 加密索引库（index.db）的 schema 与查询 SQL。
 *
 * 全部内容都是派生数据：版本或引擎标识不匹配时整库清空重建，不保留迁移。
 * 检索文档存原文 `text` 与 JS `toLowerCase()` 归一化后的 `text_norm`；FTS5
 * 用 `trigram case_sensitive 1`（与归一化后的文本同规则），候选最终仍由 JS
 * `text.toLowerCase().indexOf(needle)` 复核。
 */

export const SCHEMA_VERSION = 1

/** 写入 `index_meta.engine` 的引擎标识；与当前实现不匹配就重建。 */
export const ENGINE_TAG = 'better-sqlite3-multiple-ciphers/sqlcipher-legacy4/fts5-trigram/v1'

export const FTS_TOKENIZER = 'trigram'

export const SCHEMA_SQL = `
CREATE TABLE index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE session_sources (
  session_id    TEXT PRIMARY KEY,
  stat          TEXT,
  content_hash  TEXT,
  branch_id     TEXT,
  log_format_version INTEGER,
  damaged_lines INTEGER NOT NULL DEFAULT 0,
  turn_count    INTEGER NOT NULL DEFAULT 0,
  state         TEXT NOT NULL CHECK (state IN ('indexed','failed','missing')),
  error_code    TEXT,
  indexed_at    INTEGER NOT NULL
);

CREATE TABLE session_docs (
  doc_id      INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL,
  turn_id     TEXT NOT NULL,
  turn_index  INTEGER NOT NULL,
  field_rank  INTEGER NOT NULL,
  field       TEXT NOT NULL CHECK (field IN ('user','assistant','tool')),
  text        TEXT NOT NULL,
  text_norm   TEXT NOT NULL
);

CREATE INDEX session_docs_by_session ON session_docs(session_id, turn_index, field_rank);
CREATE INDEX session_docs_by_turn    ON session_docs(session_id, turn_id);

CREATE VIRTUAL TABLE session_docs_fts USING fts5(
  text_norm,
  content='session_docs',
  content_rowid='doc_id',
  tokenize='trigram case_sensitive 1'
);

CREATE TRIGGER session_docs_ai AFTER INSERT ON session_docs BEGIN
  INSERT INTO session_docs_fts(rowid, text_norm) VALUES (new.doc_id, new.text_norm);
END;

CREATE TRIGGER session_docs_ad AFTER DELETE ON session_docs BEGIN
  INSERT INTO session_docs_fts(session_docs_fts, rowid, text_norm)
  VALUES ('delete', old.doc_id, old.text_norm);
END;

CREATE TABLE usage_sources (
  source_key       TEXT PRIMARY KEY,
  file_id          TEXT NOT NULL,
  size             INTEGER NOT NULL,
  processed_offset INTEGER NOT NULL,
  prefix_hash      TEXT NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE usage_entries (
  row_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key   TEXT NOT NULL,
  byte_offset  INTEGER NOT NULL,
  turn_id      TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  project_id   TEXT,
  mode         TEXT,
  source       TEXT NOT NULL,
  channel_id   TEXT,
  provider     TEXT,
  model_id     TEXT,
  status       TEXT NOT NULL,
  at           INTEGER NOT NULL,
  timings      TEXT,
  duration_ms  INTEGER,
  input        INTEGER NOT NULL,
  output       INTEGER NOT NULL,
  cache_read   INTEGER NOT NULL,
  cache_write  INTEGER NOT NULL,
  tool_calls   INTEGER,
  changed_files INTEGER,
  estimated    INTEGER NOT NULL DEFAULT 0,
  UNIQUE(source_key, byte_offset)
);

CREATE INDEX usage_entries_at ON usage_entries(at);
`

/** 删表按依赖顺序：触发器、FTS 虚表、正文表、元数据、用量。 */
export const DROP_SCHEMA_SQL = `
DROP TRIGGER IF EXISTS session_docs_ai;
DROP TRIGGER IF EXISTS session_docs_ad;
DROP TABLE IF EXISTS session_docs_fts;
DROP TABLE IF EXISTS session_docs;
DROP TABLE IF EXISTS session_sources;
DROP TABLE IF EXISTS index_meta;
DROP TABLE IF EXISTS usage_entries;
DROP TABLE IF EXISTS usage_sources;
`

/**
 * 单会话 FTS 候选查询：每轮只保留 field_rank 最小的命中候选（等价 scan 的
 * 「按候选顺序取首个匹配」），最多取 perSessionLimit + 1 条用于判断截断。
 */
export const FTS_QUERY_SQL = `
WITH matched AS (
  SELECT d.turn_id AS turn_id,
         d.turn_index AS turn_index,
         d.field AS field,
         d.text AS text,
         ROW_NUMBER() OVER (PARTITION BY d.turn_id ORDER BY d.field_rank) AS r_turn
  FROM session_docs_fts
  JOIN session_docs d ON d.doc_id = session_docs_fts.rowid
  WHERE session_docs_fts MATCH ? AND d.session_id = ?
), turn_hit AS (
  SELECT * FROM matched WHERE r_turn = 1
), capped AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY turn_index) AS r_session FROM turn_hit
)
SELECT turn_id, turn_index, field, text
FROM capped
WHERE r_session <= ?
ORDER BY turn_index
`

export const UPSERT_SESSION_SOURCE_SQL = `
INSERT INTO session_sources (
  session_id, stat, content_hash, branch_id, log_format_version,
  damaged_lines, turn_count, state, error_code, indexed_at
) VALUES (?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(session_id) DO UPDATE SET
  stat = excluded.stat,
  content_hash = excluded.content_hash,
  branch_id = excluded.branch_id,
  log_format_version = excluded.log_format_version,
  damaged_lines = excluded.damaged_lines,
  turn_count = excluded.turn_count,
  state = excluded.state,
  error_code = excluded.error_code,
  indexed_at = excluded.indexed_at
`

export const UPSERT_META_SQL = `
INSERT INTO index_meta (key, value) VALUES (?, ?)
ON CONFLICT(key) DO UPDATE SET value = excluded.value
`

export const INSERT_USAGE_ENTRY_SQL = `
INSERT OR REPLACE INTO usage_entries (
  source_key, byte_offset, turn_id, session_id, project_id, mode, source,
  channel_id, provider, model_id, status, at, timings, duration_ms,
  input, output, cache_read, cache_write, tool_calls, changed_files, estimated
) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`

export const UPSERT_USAGE_SOURCE_SQL = `
INSERT INTO usage_sources (source_key, file_id, size, processed_offset, prefix_hash, updated_at)
VALUES (?,?,?,?,?,?)
ON CONFLICT(source_key) DO UPDATE SET
  file_id = excluded.file_id,
  size = excluded.size,
  processed_offset = excluded.processed_offset,
  prefix_hash = excluded.prefix_hash,
  updated_at = excluded.updated_at
`
