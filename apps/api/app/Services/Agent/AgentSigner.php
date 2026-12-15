<?php

namespace App\Services\Agent;

class AgentSigner
{
    /**
     * Canonical string shared with apps/agent/src/auth.ts:
     * timestamp, uppercased method, path + query, SHA-256 hex of the raw body.
     */
    public static function canonical(string $timestamp, string $method, string $pathWithQuery, string $body): string
    {
        return implode("\n", [$timestamp, strtoupper($method), $pathWithQuery, hash('sha256', $body)]);
    }

    public static function sign(string $token, string $timestamp, string $method, string $pathWithQuery, string $body): string
    {
        return hash_hmac('sha256', self::canonical($timestamp, $method, $pathWithQuery, $body), $token);
    }

    public static function signWithDigest(string $token, string $timestamp, string $method, string $pathWithQuery, string $bodyDigest): string
    {
        return hash_hmac('sha256', implode("\n", [$timestamp, strtoupper($method), $pathWithQuery, $bodyDigest]), $token);
    }

    /**
     * @return array{0: string, 1: string} timestamp and signature
     */
    public static function headers(string $token, string $method, string $pathWithQuery, string $body = ''): array
    {
        $timestamp = (string) time();

        return [$timestamp, self::sign($token, $timestamp, $method, $pathWithQuery, $body)];
    }
}
