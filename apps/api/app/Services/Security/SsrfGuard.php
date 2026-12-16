<?php

namespace App\Services\Security;

use App\Exceptions\OperationException;

class SsrfGuard
{
    /**
     * Validate a user-supplied outbound URL (Git clone, etc.) and reject
     * loopback, link-local, private and reserved destinations.
     */
    public static function assertPublicUrl(string $url, array $allowedSchemes = ['https', 'http']): array
    {
        $url = trim($url);
        if ($url === '' || strlen($url) > 2048 || preg_match('/[\x00-\x20\x7F]/', $url)) {
            throw new OperationException('The URL contains invalid characters.');
        }
        $parts = parse_url($url);
        if (! is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new OperationException('Enter a valid URL including scheme and host.');
        }
        $scheme = strtolower($parts['scheme']);
        if (! in_array($scheme, $allowedSchemes, true)) {
            throw new OperationException('Only '.implode('/', $allowedSchemes).' URLs are supported.');
        }
        if (isset($parts['user']) || isset($parts['pass'])) {
            throw new OperationException('Do not embed credentials in the URL. Use the access token field instead.');
        }
        $host = strtolower(trim($parts['host'], '[]'));
        if ($host === 'localhost' || str_ends_with($host, '.localhost') || str_ends_with($host, '.local') || str_ends_with($host, '.internal')) {
            throw new OperationException('The URL points to a private or local host.');
        }

        $ips = [];
        if (filter_var($host, FILTER_VALIDATE_IP)) {
            $ips[] = $host;
        } else {
            $v4 = @gethostbynamel($host) ?: [];
            $ips = array_merge($ips, $v4);
            $v6 = @dns_get_record($host, DNS_AAAA) ?: [];
            foreach ($v6 as $record) {
                if (! empty($record['ipv6'])) {
                    $ips[] = $record['ipv6'];
                }
            }
        }
        if ($ips === []) {
            throw new OperationException('The host could not be resolved.');
        }
        foreach (array_unique($ips) as $ip) {
            if (! self::isPublicIp($ip)) {
                throw new OperationException('The URL resolves to a private, loopback or reserved address.');
            }
        }

        return $parts;
    }

    /**
     * Check whether an IPv4/IPv6 address is globally routable (rejects private,
     * reserved, loopback, link-local, ULA, and RFC 6598 CGNAT 100.64.0.0/10).
     */
    public static function isPublicIp(string $ip): bool
    {
        if (! filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
            return false;
        }
        if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
            $long = ip2long($ip);
            if ($long === false) {
                return false;
            }
            // Reject RFC 6598 Shared Address Space / CGNAT (100.64.0.0/10) — used by Tailscale & cloud VPCs.
            $cgnatNet = ip2long('100.64.0.0');
            $cgnatMask = ~((1 << (32 - 10)) - 1);
            if (($long & $cgnatMask) === ($cgnatNet & $cgnatMask)) {
                return false;
            }
        } elseif (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
            $packed = @inet_pton($ip);
            if ($packed === false || strlen($packed) !== 16) {
                return false;
            }
            $firstByte = ord($packed[0]);
            $secondByte = ord($packed[1]);
            // Reject IPv6 ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8).
            if (($firstByte & 0xFE) === 0xFC || ($firstByte === 0xFE && ($secondByte & 0xC0) === 0x80) || $firstByte === 0xFF) {
                return false;
            }
        }

        return true;
    }

    public static function isPrivateHost(string $host): bool
    {
        $host = strtolower(trim($host, '[]'));
        if ($host === 'localhost' || str_ends_with($host, '.localhost') || str_ends_with($host, '.local') || str_ends_with($host, '.internal')) {
            return true;
        }
        if (filter_var($host, FILTER_VALIDATE_IP)) {
            return ! self::isPublicIp($host);
        }
        $ips = array_values(array_filter(array_merge(
            @gethostbynamel($host) ?: [],
            array_map(fn ($r) => $r['ipv6'] ?? '', @dns_get_record($host, DNS_AAAA) ?: []),
        )));
        if ($ips === []) {
            return true;
        }
        foreach ($ips as $ip) {
            if (! self::isPublicIp($ip)) {
                return true;
            }
        }

        return false;
    }
}
