<?php

declare(strict_types=1);


return new class {
    public function up(PDO $db): void
    {
        // Connection tokens for Claude Desktop (MCP) and other programs (ApiTokenService): each works as
        // the user who made it, with that user's permissions, until it is revoked, expires or the account closes.
        $db->exec(<<<SQL
            CREATE TABLE IF NOT EXISTS api_tokens (
                id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                user_id INT UNSIGNED NOT NULL,
                name VARCHAR(100) NOT NULL,
                role VARCHAR(32) NULL,
                token_hash CHAR(64) NOT NULL,
                token_hint VARCHAR(16) NOT NULL,
                created_ip VARCHAR(45) NULL,
                created_at DATETIME NOT NULL,
                expires_at DATETIME NULL,
                last_used_at DATETIME NULL,
                last_ip VARCHAR(45) NULL,
                last_client VARCHAR(100) NULL,
                revoked_at DATETIME NULL,
                revoked_by INT UNSIGNED NULL,
                UNIQUE KEY uq_api_token_hash (token_hash),
                KEY idx_api_token_user (user_id, revoked_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        SQL);
    }

    public function down(PDO $db): void
    {
        $db->exec('DROP TABLE IF EXISTS api_tokens');
    }
};
