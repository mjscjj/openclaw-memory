CREATE TABLE IF NOT EXISTS mem9_tenants (
  id          VARCHAR(64) PRIMARY KEY,
  name        VARCHAR(255) NOT NULL,
  status      VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS mem9_memories (
  id            CHAR(36) PRIMARY KEY,
  tenant_id     VARCHAR(64) NOT NULL,
  content       MEDIUMTEXT NOT NULL,
  source        VARCHAR(255) NULL,
  tags_json     MEDIUMTEXT NULL,
  tags_text     TEXT NULL,
  metadata_json MEDIUMTEXT NULL,
  memory_type   VARCHAR(20) NOT NULL DEFAULT 'pinned',
  state         VARCHAR(20) NOT NULL DEFAULT 'active',
  agent_id      VARCHAR(255) NULL,
  session_id    VARCHAR(255) NULL,
  version       INT NOT NULL DEFAULT 1,
  updated_by    VARCHAR(255) NULL,
  deleted_at    TIMESTAMP NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_mem9_tenant_state_updated (tenant_id, state, updated_at),
  INDEX idx_mem9_tenant_source (tenant_id, source),
  INDEX idx_mem9_tenant_agent (tenant_id, agent_id),
  INDEX idx_mem9_tenant_session (tenant_id, session_id),
  CONSTRAINT fk_mem9_tenant FOREIGN KEY (tenant_id) REFERENCES mem9_tenants(id)
);

-- Optional for larger datasets if your MySQL variant supports it:
-- CREATE FULLTEXT INDEX ftx_mem9_content ON mem9_memories(content, tags_text, source);
