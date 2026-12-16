<?php

namespace App\Services;

use App\Models\Domain;
use App\Models\Project;
use Illuminate\Support\Collection;

class TraefikService
{
    public function network(): string
    {
        return (string) app(SettingsService::class)->get('traefik_network', config('panel.traefik_network', 'cloud-panel'));
    }

    public function isInternalHost(string $host): bool
    {
        $host = strtolower(rtrim($host, '.'));
        $bare = ltrim($host, '*.');
        if (in_array($bare, ['localhost', 'internal'], true)) {
            return true;
        }
        foreach (['.localhost', '.test', '.local', '.internal', '.lan', '.home.arpa'] as $suffix) {
            if (str_ends_with($bare, $suffix)) {
                return true;
            }
        }
        $internal = strtolower((string) app(SettingsService::class)->get('internal_domain'));
        if ($internal !== '') {
            $internal = ltrim($internal, '.');
            if ($bare === $internal || str_ends_with($bare, '.'.$internal)) {
                return true;
            }
        }

        return false;
    }

    public function routerName(Domain $domain): string
    {
        return 'cp-'.substr(hash('sha256', $domain->id), 0, 16);
    }

    /**
     * Generate Traefik v3 Docker provider labels for all routable domains of a project.
     *
     * @param  Collection<int, Domain>  $domains
     * @return array<string, string>
     */
    public function labelsForProject(Project $project, Collection $domains): array
    {
        $network = $this->network();
        $labels = [
            'traefik.enable' => 'true',
            'traefik.docker.network' => $network,
        ];
        $resolver = (string) config('panel.traefik.cert_resolver', 'letsencrypt');
        $dnsResolver = (string) config('panel.traefik.dns_challenge_resolver', 'cloudflare');

        foreach ($domains as $domain) {
            if (in_array($domain->status, ['disabled', 'error'], true)) {
                continue;
            }
            $router = $this->routerName($domain);
            $host = strtolower(trim($domain->host));
            $isWildcard = str_starts_with($host, '*.');
            $internal = $this->isInternalHost($host) || $project->type === 'game';
            $useTls = (bool) $domain->ssl_enabled && ! $internal;
            $port = (int) ($domain->target_port ?: $project->port ?: 80);
            $rule = 'Host(`'.$host.'`)';
            if ($domain->path_prefix && str_starts_with($domain->path_prefix, '/')) {
                $prefix = rtrim($domain->path_prefix, '/');
                if ($prefix === '') {
                    $prefix = '/';
                }
                $rule .= ' && PathPrefix(`'.$prefix.'`)';
            }

            // Traefik router/service names are shared per domain so a redeploy
            // smoothly swaps the backend container behind the same route.
            $service = $router.'-svc';
            $labels["traefik.http.services.{$service}.loadbalancer.server.port"] = (string) $port;
            $labels["traefik.http.routers.{$router}.service"] = $service;

            $middlewares = [];
            $httpOnlyMiddlewares = [];
            $redirect = trim((string) $domain->redirect_to);
            if ($redirect !== '') {
                $mw = $router.'-redirect';
                $escapedHost = preg_quote($host, '/');
                $labels["traefik.http.middlewares.{$mw}.redirectregex.regex"] = '^https?://'.$escapedHost.'(/.*)?$';
                $labels["traefik.http.middlewares.{$mw}.redirectregex.replacement"] = rtrim($redirect, '/').'${1}';
                $labels["traefik.http.middlewares.{$mw}.redirectregex.permanent"] = 'true';
                $middlewares[] = $mw;
                $httpOnlyMiddlewares[] = $mw;
            } else {
                if ($useTls && $domain->redirect_https) {
                    $mw = $router.'-https';
                    $labels["traefik.http.middlewares.{$mw}.redirectscheme.scheme"] = 'https';
                    $labels["traefik.http.middlewares.{$mw}.redirectscheme.permanent"] = 'true';
                    $middlewares[] = $mw;
                    // Plaintext HTTP redirect router must ONLY redirect to HTTPS (never prompt Basic Auth over HTTP).
                    $httpOnlyMiddlewares[] = $mw;
                }

                $headers = is_array($domain->custom_headers) ? $domain->custom_headers : [];
                $headerLabels = [];
                foreach ($headers as $name => $value) {
                    if (is_string($name) && preg_match('/^[A-Za-z0-9-]{1,64}$/', $name) && is_scalar($value)) {
                        $safe = str_replace(["\r", "\n"], '', (string) $value);
                        $headerLabels["traefik.http.middlewares.{$router}-headers.headers.customresponseheaders.{$name}"] = $safe;
                    }
                }
                if ($headerLabels !== []) {
                    $labels = array_merge($labels, $headerLabels);
                    $middlewares[] = $router.'-headers';
                }

                // Optional Basic Auth protection (htpasswd user:hash entries)
                if ($domain->basic_auth_enabled && is_string($domain->basic_auth_users) && trim($domain->basic_auth_users) !== '') {
                    $authMw = $router.'-auth';
                    $entries = array_values(array_filter(array_map('trim', preg_split('/\r\n|\r|\n|,/', $domain->basic_auth_users) ?: [])));
                    if ($entries !== []) {
                        $labels["traefik.http.middlewares.{$authMw}.basicauth.users"] = implode(',', $entries);
                        $middlewares[] = $authMw;
                    }
                }

                // Optional per-domain Rate Limiting
                if ($domain->rate_limit_avg && (int) $domain->rate_limit_avg > 0) {
                    $rlMw = $router.'-ratelimit';
                    $avg = (int) $domain->rate_limit_avg;
                    $burst = max($avg, (int) ($domain->rate_limit_burst ?: $avg * 2));
                    $labels["traefik.http.middlewares.{$rlMw}.ratelimit.average"] = (string) $avg;
                    $labels["traefik.http.middlewares.{$rlMw}.ratelimit.burst"] = (string) $burst;
                    $middlewares[] = $rlMw;
                }

                // Optional IP Allowlist (CIDR / IPv4 / IPv6)
                $allowlist = is_array($domain->ip_allowlist) ? array_values(array_filter(array_map('trim', $domain->ip_allowlist))) : [];
                if ($allowlist !== []) {
                    $ipMw = $router.'-ipallow';
                    $labels["traefik.http.middlewares.{$ipMw}.ipallowlist.sourcerange"] = implode(',', $allowlist);
                    $middlewares[] = $ipMw;
                }

                // Optional Gzip / Brotli compression
                if ($domain->compression_enabled) {
                    $compMw = $router.'-compress';
                    $labels["traefik.http.middlewares.{$compMw}.compress"] = 'true';
                    $middlewares[] = $compMw;
                }
            }

            $healthPath = $domain->health_path ?: $project->health_path;
            if ($healthPath) {
                $labels["traefik.http.services.{$service}.loadbalancer.healthcheck.path"] = $healthPath;
                $labels["traefik.http.services.{$service}.loadbalancer.healthcheck.interval"] = '5s';
                $labels["traefik.http.services.{$service}.loadbalancer.healthcheck.timeout"] = '3s';
            }

            $hasCustomSsl = ! empty($domain->custom_ssl_cert) && ! empty($domain->custom_ssl_key);
            $attach = function (string $name, string $entrypoint, ?bool $tls, ?array $routerMiddlewares = null) use (&$labels, $rule, $middlewares, $isWildcard, $dnsResolver, $resolver, $host, $service, $hasCustomSsl) {
                $activeMiddlewares = $routerMiddlewares ?? $middlewares;
                $labels["traefik.http.routers.{$name}.rule"] = $rule;
                $labels["traefik.http.routers.{$name}.service"] = $service;
                $labels["traefik.http.routers.{$name}.entrypoints"] = $entrypoint;
                if ($activeMiddlewares !== []) {
                    $labels["traefik.http.routers.{$name}.middlewares"] = implode(',', $activeMiddlewares);
                }
                if ($tls) {
                    $labels["traefik.http.routers.{$name}.tls"] = 'true';
                    if (! $hasCustomSsl) {
                        // Wildcard certificates require a DNS-01 challenge.
                        $labels["traefik.http.routers.{$name}.tls.certresolver"] = $isWildcard ? $dnsResolver : $resolver;
                        if ($isWildcard) {
                            $labels["traefik.http.routers.{$name}.tls.domains[0].main"] = substr($host, 2);
                            $labels["traefik.http.routers.{$name}.tls.domains[0].sans"] = $host;
                        }
                    }
                } else {
                    $labels["traefik.http.routers.{$name}.tls"] = 'false';
                }
            };

            $httpEntrypoint = (string) config('panel.traefik.entrypoint_http', 'web');
            $httpsEntrypoint = (string) config('panel.traefik.entrypoint_https', 'websecure');

            if ($redirect === '') {
                if ($useTls) {
                    if ($domain->redirect_https) {
                        $attach($router.'-http', $httpEntrypoint, false, $httpOnlyMiddlewares);
                        $attach($router, $httpsEntrypoint, true, $middlewares);
                    } else {
                        // Separate HTTP and HTTPS routers so port 80 works without TLS while port 443 terminates TLS.
                        $attach($router.'-http', $httpEntrypoint, false, $middlewares);
                        $attach($router, $httpsEntrypoint, true, $middlewares);
                    }
                } else {
                    $attach($router, $httpEntrypoint, false, $middlewares);
                }
            } else {
                // Redirect-only route: serve HTTP and (when TLS is enabled) HTTPS separately.
                if ($useTls) {
                    $attach($router.'-http', $httpEntrypoint, false, $httpOnlyMiddlewares);
                    $attach($router, $httpsEntrypoint, true, $middlewares);
                } else {
                    $attach($router, $httpEntrypoint, false, $middlewares);
                }
            }
        }

        return $labels;
    }

    /**
     * Security headers applied to every container by default.
     *
     * @return array<string, string>
     */
    public function baseLabels(): array
    {
        return [
            'cloud-panel.managed' => 'true',
        ];
    }
}
