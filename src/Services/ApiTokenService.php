<?php

declare(strict_types=1);

namespace App\Services;

use PDO;

/**
 * Connection tokens (api_tokens, migration 0094) for Claude Desktop (MCP, see McpController) and other
 * programs. A user makes them for themself on the web; each token signs a request in as that user,
 * with the role chosen when it was made, so it can do exactly what the user could do on the web.
 * Only the token's SHA-256 is kept: the token itself is shown once, when it is made.
 */
class ApiTokenService
{
    public const PREFIX = 'rvc_';
    public const MAX_PER_USER = 20;
    public const NOT_MIGRATED = 'ยังใช้งานการเชื่อมต่อ Claude ไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0094) ที่หน้าจัดการฐานข้อมูลก่อน';

    public function __construct(private PDO $db, private AuditLogger $audit)
    {
    }

    public static function notMigrated(\Throwable $e): bool
    {
        return $e instanceof \PDOException && in_array($e->getCode(), ['42S02', '42S22'], true);
    }

    /** A connection token, as opposed to a device token (which has no prefix). */
    public static function looksLikeToken(string $token): bool
    {
        return str_starts_with($token, self::PREFIX) && strlen($token) >= 40;
    }

    /** @return array{token:string, data:array} the token in clear (shown once) and the saved row */
    public function create(int $userId, string $name, ?string $role, ?int $days, ?string $ip): array
    {
        $count = $this->db->prepare('SELECT COUNT(*) FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())');
        $count->execute([$userId]);
        if ((int) $count->fetchColumn() >= self::MAX_PER_USER) {
            throw new \DomainException('มีโทเคนที่ใช้งานอยู่ครบ ' . self::MAX_PER_USER . ' รายการแล้ว กรุณายกเลิกโทเคนที่ไม่ใช้ก่อน');
        }
        $name = trim($name) !== '' ? mb_substr(trim($name), 0, 100) : 'Claude Desktop';
        $token = self::PREFIX . bin2hex(random_bytes(24));
        $expires = $days !== null && $days > 0 ? date('Y-m-d H:i:s', time() + min($days, 3650) * 86400) : null;
        $this->db->prepare(
            'INSERT INTO api_tokens (user_id, name, role, token_hash, token_hint, created_ip, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)'
        )->execute([$userId, $name, $role, hash('sha256', $token), substr($token, 0, 8) . '…' . substr($token, -4), $ip, $expires]);
        $id = (int) $this->db->lastInsertId();
        $this->audit->log('api_tokens', $id, 'create', null, ['name' => $name, 'role' => $role, 'expires_at' => $expires], $userId, $ip);
        return ['token' => $token, 'data' => $this->view($this->find($id))];
    }

    public function forUser(int $userId): array
    {
        $stmt = $this->db->prepare('SELECT * FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY id DESC');
        $stmt->execute([$userId]);
        return array_map([$this, 'view'], $stmt->fetchAll());
    }

    /** Every token still working, with its owner (for the admin). */
    public function allActive(): array
    {
        return array_map([$this, 'view'], $this->db->query(
            'SELECT t.*, u.full_name AS user_name FROM api_tokens t JOIN users u ON u.id = t.user_id
             WHERE t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > NOW()) ORDER BY t.last_used_at IS NULL, t.last_used_at DESC'
        )->fetchAll());
    }

    public function revoke(int $id, int $userId, bool $isAdmin, ?string $ip): void
    {
        $row = $this->find($id);
        if (!$row || $row['revoked_at'] !== null || (!$isAdmin && (int) $row['user_id'] !== $userId)) {
            throw new \DomainException('ไม่พบโทเคนนี้');
        }
        $this->db->prepare('UPDATE api_tokens SET revoked_at = NOW(), revoked_by = ? WHERE id = ?')->execute([$userId, $id]);
        $this->audit->log('api_tokens', $id, 'update', ['revoked_at' => null], ['event' => 'revoke', 'name' => $row['name'], 'owner_id' => (int) $row['user_id']], $userId, $ip);
    }

    /** The working token with this value, or null (unknown, revoked or expired). */
    public function byToken(string $token): ?array
    {
        if (!self::looksLikeToken($token)) {
            return null;
        }
        $stmt = $this->db->prepare('SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())');
        $stmt->execute([hash('sha256', $token)]);
        $row = $stmt->fetch();
        return $row ?: null;
    }

    /** Records the use; written at most once a minute per token so busy sessions do not write on every call. */
    public function touch(array $row, ?string $ip, string $client = ''): void
    {
        $this->db->prepare(
            'UPDATE api_tokens SET last_used_at = NOW(), last_ip = ?, last_client = COALESCE(NULLIF(?, \'\'), last_client)
             WHERE id = ? AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL 1 MINUTE OR NOT (last_ip <=> ?))'
        )->execute([$ip, mb_substr($client, 0, 100), (int) $row['id'], $ip]);
    }

    private function find(int $id): ?array
    {
        $stmt = $this->db->prepare('SELECT * FROM api_tokens WHERE id = ?');
        $stmt->execute([$id]);
        return $stmt->fetch() ?: null;
    }

    private function view(array $r): array
    {
        return [
            'id' => (int) $r['id'],
            'name' => $r['name'],
            'role' => $r['role'],
            'hint' => $r['token_hint'],
            'created_at' => $r['created_at'],
            'expires_at' => $r['expires_at'],
            'last_used_at' => $r['last_used_at'],
            'last_ip' => $r['last_ip'],
            'last_client' => $r['last_client'],
            'user_id' => (int) $r['user_id'],
        ] + (isset($r['user_name']) ? ['user_name' => $r['user_name']] : []);
    }
}
