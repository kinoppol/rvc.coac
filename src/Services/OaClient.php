<?php

declare(strict_types=1);

namespace App\Services;

use App\Support\OaConfig;

/**
 * Server-side HTTP client for RVC-ONE. Never logs token_id / token_key /
 * client_secret — error messages carry only the HTTP status and API error code.
 */
class OaClient
{
    /**
     * Verifies an SSO token pair. Returns the "user" (and "org" when shared)
     * on success, or null when RVC-ONE says the token is invalid/expired.
     *
     * @return array{user: array, org: ?array}|null
     * @throws OaApiException when RVC-ONE cannot be reached or answers garbage
     */
    public function verifyToken(string $tokenId, string $tokenKey): ?array
    {
        $clientId = (string) OaConfig::get('client_id');
        $secret = (string) OaConfig::get('client_secret');
        $opts = [
            CURLOPT_POSTFIELDS => http_build_query(['token_id' => $tokenId, 'token_key' => $tokenKey, 'client_id' => $clientId]),
            CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded', 'Accept: application/json'],
        ];
        // RVC-ONE checks the calling app with client_id + client_secret (HTTP Basic).
        if ($secret !== '') {
            $opts[CURLOPT_HTTPAUTH] = CURLAUTH_BASIC;
            $opts[CURLOPT_USERPWD] = $clientId . ':' . $secret;
        }
        [$status, $data] = $this->send('POST', (string) OaConfig::get('verify_url'), $opts);

        if ($status === 200 && ($data['valid'] ?? false) === true && is_array($data['user'] ?? null)) {
            return ['user' => $data['user'], 'org' => is_array($data['org'] ?? null) ? $data['org'] : null];
        }
        $code = is_string($data['error'] ?? null) ? $data['error'] : 'http_' . $status;
        if ($code === 'invalid_client') {
            throw new OaApiException('verify_token: ' . $code . ' (HTTP ' . $status . ')', $status, 'invalid_client');
        }
        if (in_array($status, [400, 401, 403], true) || ($data['valid'] ?? null) === false) {
            error_log('[oa-sso] verify_token rejected: ' . $code . ' (HTTP ' . $status . ')');
            return null;
        }
        throw new OaApiException('verify_token ตอบกลับไม่ถูกต้อง (HTTP ' . $status . ')', $status);
    }

    /**
     * One page of the user-sync API. Retries network errors and 5xx a few
     * times with backoff; 4xx are returned to the caller as OaApiException
     * with the API error code (sync_disabled, bad_cursor, ...).
     *
     * @param array{type?: string, since?: string, limit?: int, cursor?: string} $params
     */
    public function fetchUsers(array $params, int $attempts = 3): array
    {
        $url = (string) OaConfig::get('users_url') . '?' . http_build_query(array_filter(
            $params,
            fn ($v) => $v !== null && $v !== ''
        ));
        $auth = OaConfig::get('client_id') . ':' . OaConfig::get('client_secret');

        $last = null;
        for ($i = 1; $i <= $attempts; $i++) {
            if ($i > 1) {
                usleep(500000 * ($i - 1));
            }
            try {
                [$status, $data] = $this->send('GET', $url, [
                    CURLOPT_HTTPAUTH => CURLAUTH_BASIC,
                    CURLOPT_USERPWD => $auth,
                    CURLOPT_HTTPHEADER => ['Accept: application/json'],
                ]);
            } catch (OaApiException $e) {
                $last = $e; // network error / timeout: retry
                continue;
            }
            if ($status === 200 && ($data['ok'] ?? false) === true) {
                return $data;
            }
            $code = is_string($data['error'] ?? null) ? $data['error'] : 'http_' . $status;
            $message = is_string($data['message'] ?? null) ? ' — ' . $data['message'] : '';
            $last = new OaApiException('users API: ' . $code . $message . ' (HTTP ' . $status . ')', $status, $code);
            if ($status < 500) {
                throw $last; // client errors will not fix themselves
            }
        }
        throw $last;
    }

    /**
     * Sends one request. RVC-ONE sits behind Cloudflare, which answers plain
     * http with a 301 to https; when that is all a redirect does (same host,
     * http → https) the request is sent again to the https URL, keeping the
     * method, body and credentials. Any other redirect is not followed.
     *
     * @return array{0: int, 1: ?array}
     */
    private function send(string $method, string $url, array $opts, bool $retried = false): array
    {
        [$status, $raw, $location] = $this->request($method, $url, $opts);
        if (!$retried && in_array($status, [301, 302, 307, 308], true) && $this->isHttpsUpgrade($url, $location)) {
            return $this->send($method, $location, $opts, true);
        }
        $data = json_decode((string) $raw, true);
        return [$status, is_array($data) ? $data : null];
    }

    private function isHttpsUpgrade(string $from, string $to): bool
    {
        $a = parse_url($from);
        $b = parse_url($to);
        return ($a['scheme'] ?? '') === 'http' && ($b['scheme'] ?? '') === 'https'
            && strcasecmp((string) ($a['host'] ?? ''), (string) ($b['host'] ?? '')) === 0;
    }

    /** @return array{0: int, 1: string, 2: string} [status, body, redirect url] */
    private function request(string $method, string $url, array $opts): array
    {
        $timeout = (int) OaConfig::get('timeout');
        $ch = curl_init($url);
        curl_setopt_array($ch, $opts + [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_CONNECTTIMEOUT => min(5, $timeout),
            CURLOPT_TIMEOUT => $timeout,
            CURLOPT_FOLLOWLOCATION => false,
        ]);
        if ($method === 'POST') {
            curl_setopt($ch, CURLOPT_POST, true);
        }
        $raw = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $location = (string) curl_getinfo($ch, CURLINFO_REDIRECT_URL);
        $errno = curl_errno($ch);
        $error = curl_error($ch);
        curl_close($ch);

        if ($raw === false || $errno !== 0) {
            throw new OaApiException('เชื่อมต่อ RVC-ONE ไม่สำเร็จ (curl error ' . $errno . ': ' . $error . ')', 0, 'network');
        }
        return [$status, (string) $raw, $location];
    }
}
