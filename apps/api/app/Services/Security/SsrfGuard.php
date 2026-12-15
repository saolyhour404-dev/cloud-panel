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
            if (! filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
                throw new OperationException('The URL resolves to a private, loopback or reserved address.');
            }
        }

        return $parts;
    }

    public static function isPrivateHost(string $host): bool
    {
        $host = strtolower(trim($host, '[]'));
        if ($host === 'localhost' || str_ends_with($host, '.localhost') || str_ends_with($host, '.local') || str_ends_with($host, '.internal')) {
            return true;
        }
        if (filter_var($host, FILTER_VALIDATE_IP)) {
            return ! filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE);
        }
        $ips = array_merge(@gethostbynamel($host) ?: [], array_map(fn ($r) => $r['ipv6'] ?? '', @dns_get_record($host, DNS_AAAA) ?: []));
        foreach (array_filter($ips) as $ip) {
            if (! filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
                return true;
            }
        }

        return $ips === [];
    }
}
