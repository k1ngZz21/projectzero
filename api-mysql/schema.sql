-- LinkUp - API 1 - MySQL schema
-- Responsibility: user accounts, authentication data, conversations, participants.
-- Compatible with MySQL 8.0.16+ (and MariaDB 10.4+). Engine InnoDB is required for
-- foreign keys and transactions.

CREATE TABLE IF NOT EXISTS users (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username      VARCHAR(32)  NOT NULL,
  email         VARCHAR(255) NOT NULL,
  display_name  VARCHAR(64)  NOT NULL,
  bio           VARCHAR(280) NULL,
  avatar_color  CHAR(7)      NOT NULL DEFAULT '#3D5A80',
  presence      ENUM('online','away','busy','offline') NOT NULL DEFAULT 'offline',
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username),
  UNIQUE KEY uq_users_email (email),
  CONSTRAINT chk_users_color CHECK (avatar_color REGEXP '^#[0-9A-Fa-f]{6}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Kept apart from `users` so profile reads never touch password hashes.
CREATE TABLE IF NOT EXISTS auth_credentials (
  user_id             INT UNSIGNED NOT NULL,
  password_hash       VARCHAR(100) NOT NULL,           -- bcrypt, cost 11
  failed_attempts     TINYINT UNSIGNED NOT NULL DEFAULT 0,
  locked_until        DATETIME NULL,
  password_changed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  CONSTRAINT fk_cred_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per issued login token (jti). Logout sets revoked_at.
CREATE TABLE IF NOT EXISTS auth_sessions (
  id          CHAR(36)     NOT NULL,
  user_id     INT UNSIGNED NOT NULL,
  user_agent  VARCHAR(255) NULL,
  issued_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at  DATETIME     NOT NULL,
  revoked_at  DATETIME     NULL,
  PRIMARY KEY (id),
  KEY idx_sessions_user (user_id),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS conversations (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  type         ENUM('direct','group') NOT NULL,
  title        VARCHAR(100) NULL,
  created_by   INT UNSIGNED NOT NULL,
  direct_key   VARCHAR(32)  NULL,      -- "minId:maxId" for direct chats, prevents duplicates
  is_archived  TINYINT(1)   NOT NULL DEFAULT 0,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_conv_direct_key (direct_key),
  KEY idx_conv_creator (created_by),
  CONSTRAINT fk_conv_creator FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT chk_conv_group_title CHECK (type = 'direct' OR title IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS conversation_participants (
  conversation_id INT UNSIGNED NOT NULL,
  user_id         INT UNSIGNED NOT NULL,
  role            ENUM('owner','admin','member') NOT NULL DEFAULT 'member',
  joined_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  muted           TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id),
  KEY idx_part_user (user_id),
  CONSTRAINT fk_part_conv FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  CONSTRAINT fk_part_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Outcome of every transaction the API runs. Written AFTER commit/rollback,
-- so rolled-back attempts are still recorded for the demonstration.
CREATE TABLE IF NOT EXISTS transaction_log (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  operation   VARCHAR(64)  NOT NULL,
  outcome     ENUM('COMMIT','ROLLBACK') NOT NULL,
  user_id     INT UNSIGNED NULL,
  detail      VARCHAR(500) NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_txlog_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
