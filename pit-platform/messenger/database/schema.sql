-- =====================================================================
-- Messenger database (MySQL / MariaDB, InnoDB)
-- Database: messenger_db   API: messenger/backend (port 8001)
-- Safe to run repeatedly: every statement is CREATE ... IF NOT EXISTS.
-- =====================================================================

CREATE TABLE IF NOT EXISTS users (
  id             INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  username       VARCHAR(32)      NOT NULL,
  display_name   VARCHAR(80)      NOT NULL,
  email          VARCHAR(120)     NOT NULL,
  password_hash  VARCHAR(100)     NOT NULL,
  bio            VARCHAR(280)     NULL,
  status         ENUM('online','away','busy','offline') NOT NULL DEFAULT 'offline',
  avatar_color   CHAR(7)          NOT NULL DEFAULT '#3d5a80',
  created_at     DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at   DATETIME(3)      NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username),
  UNIQUE KEY uq_users_email (email),
  CONSTRAINT ck_users_username CHECK (CHAR_LENGTH(username) BETWEEN 3 AND 32)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS conversations (
  id               INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  type             ENUM('direct','group') NOT NULL,
  title            VARCHAR(100)  NULL,
  description      VARCHAR(280)  NULL,
  created_by       INT UNSIGNED  NOT NULL,
  -- "<lowId>:<highId>" for one-to-one chats, so a pair has only one direct conversation.
  direct_key       VARCHAR(23)   NULL,
  created_at       DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  last_message_at  DATETIME(3)   NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_conversations_direct_key (direct_key),
  KEY idx_conversations_last_message (last_message_at),
  CONSTRAINT fk_conversations_creator FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT ck_conversations_group_title CHECK (type = 'direct' OR (title IS NOT NULL AND CHAR_LENGTH(title) > 0)),
  CONSTRAINT ck_conversations_direct_key CHECK ((type = 'direct') = (direct_key IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id       INT UNSIGNED     NOT NULL,
  user_id               INT UNSIGNED     NOT NULL,
  role                  ENUM('owner','admin','member') NOT NULL DEFAULT 'member',
  joined_at             DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_read_message_id  BIGINT UNSIGNED  NULL,
  PRIMARY KEY (conversation_id, user_id),
  KEY idx_members_user (user_id),
  CONSTRAINT fk_members_conversation FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  CONSTRAINT fk_members_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS messages (
  id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  conversation_id  INT UNSIGNED     NOT NULL,
  sender_id        INT UNSIGNED     NOT NULL,
  body             TEXT             NOT NULL,
  priority         ENUM('normal','important','urgent') NOT NULL DEFAULT 'normal',
  created_at       DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  edited_at        DATETIME(3)      NULL,
  deleted_at       DATETIME(3)      NULL,
  PRIMARY KEY (id),
  KEY idx_messages_conversation (conversation_id, id),
  KEY idx_messages_priority (conversation_id, priority),
  KEY idx_messages_sender (sender_id),
  CONSTRAINT fk_messages_conversation FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  CONSTRAINT fk_messages_sender FOREIGN KEY (sender_id) REFERENCES users(id),
  CONSTRAINT ck_messages_body CHECK (CHAR_LENGTH(body) BETWEEN 1 AND 4000)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS message_reactions (
  message_id  BIGINT UNSIGNED  NOT NULL,
  user_id     INT UNSIGNED     NOT NULL,
  emoji       VARCHAR(16)      NOT NULL,
  created_at  DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (message_id, user_id, emoji),
  KEY idx_reactions_user (user_id),
  CONSTRAINT fk_reactions_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_reactions_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
