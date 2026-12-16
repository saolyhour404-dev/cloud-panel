<?php

namespace App\Services;

use App\Models\Domain;
use App\Models\Project;
use Illuminate\Support\Collection;
use Symfony\Component\Yaml\Yaml;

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

    public function dynamicConfigKey(Domain $domain): string
    {
        return 'cp-domain-'.$domain->id;
    }

    public function hostRule(Domain $domain): string
    {
        $hosts = $domain->allHosts();
        if ($hosts === []) {
            $hosts = [strtolower(trim((string) $domain->host))];
        }
        $parts = array_map(fn (string $h) => 'Host(`'.$h.'`)', $hosts);

        return count($parts) === 1 ? $parts[0] : '('.implode(' || ', $parts).')';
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
            $allHosts = $domain->allHosts();
            $isWildcard = str_starts_with($host, '*.');
            $internal = $this->isInternalHost($host) || $project->type === 'game';
            $useTls = (bool) $domain->ssl_enabled && ! $internal;
            $port = (int) ($domain->target_port ?: $project->port ?: 80);
            $rule = $this->hostRule($domain);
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
                $escapedHosts = array_map(fn (string $h) => preg_quote($h, '/'), $allHosts ?: [$host]);
                $hostPattern = count($escapedHosts) === 1 ? $escapedHosts[0] : '(?:'.implode('|', $escapedHosts).')';
                $labels["traefik.http.middlewares.{$mw}.redirectregex.regex"] = '^https?://'.$hostPattern.'(/.*)?$';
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

    /**
     * Generate a Traefik v3 dynamic file-provider YAML document for a domain's
     * imported custom TLS certificate and/or path-based reverse proxy locations
     * (e.g. `location ^~ /api/ { proxy_pass http://167.254.241.39:50295; }`).
     *
     * Returns null when the domain needs no dynamic file-provider entries.
     */
    public function dynamicConfigForDomain(Domain $domain, string $certsBaseDir = '/etc/traefik/dynamic/certs'): ?string
    {
        if (in_array($domain->status, ['disabled', 'error'], true)) {
            return null;
        }

        $config = [];
        $key = $this->dynamicConfigKey($domain);
        $routerBase = $this->routerName($domain);
        $host = strtolower(trim((string) $domain->host));
        $isWildcard = str_starts_with($host, '*.');
        $internal = $this->isInternalHost($host);
        $useTls = (bool) $domain->ssl_enabled && ! $internal;
        $hasCustomSsl = ! empty($domain->custom_ssl_cert) && ! empty($domain->custom_ssl_key);
        $resolver = (string) config('panel.traefik.cert_resolver', 'letsencrypt');
        $dnsResolver = (string) config('panel.traefik.dns_challenge_resolver', 'cloudflare');
        $httpEntrypoint = (string) config('panel.traefik.entrypoint_http', 'web');
        $httpsEntrypoint = (string) config('panel.traefik.entrypoint_https', 'websecure');

        if ($useTls && $hasCustomSsl) {
            $base = rtrim($certsBaseDir, '/');
            $config['tls'] = [
                'certificates' => [[
                    'certFile' => "{$base}/{$key}.crt",
                    'keyFile' => "{$base}/{$key}.key",
                ]],
            ];
        }

        $routes = is_array($domain->proxy_routes) ? array_values($domain->proxy_routes) : [];
        if ($routes !== [] && trim((string) $domain->redirect_to) === '') {
            $routers = [];
            $services = [];
            $middlewares = [];
            $transports = [];
            $sharedMiddlewares = [];

            if ($useTls && $domain->redirect_https) {
                $httpsMw = "{$routerBase}-dyn-https";
                $middlewares[$httpsMw] = [
                    'redirectScheme' => [
                        'scheme' => 'https',
                        'permanent' => true,
                    ],
                ];
            }

            $headers = is_array($domain->custom_headers) ? $domain->custom_headers : [];
            $customRespHeaders = [];
            foreach ($headers as $name => $value) {
                if (is_string($name) && preg_match('/^[A-Za-z0-9-]{1,64}$/', $name) && is_scalar($value)) {
                    $customRespHeaders[$name] = str_replace(["\r", "\n"], '', (string) $value);
                }
            }
            if ($customRespHeaders !== []) {
                $hdrMw = "{$routerBase}-dyn-headers";
                $middlewares[$hdrMw] = [
                    'headers' => [
                        'customResponseHeaders' => $customRespHeaders,
                    ],
                ];
                $sharedMiddlewares[] = $hdrMw;
            }

            if ($domain->basic_auth_enabled && is_string($domain->basic_auth_users) && trim($domain->basic_auth_users) !== '') {
                $entries = array_values(array_filter(array_map('trim', preg_split('/\r\n|\r|\n|,/', $domain->basic_auth_users) ?: [])));
                if ($entries !== []) {
                    $authMw = "{$routerBase}-dyn-auth";
                    $middlewares[$authMw] = [
                        'basicAuth' => [
                            'users' => $entries,
                        ],
                    ];
                    $sharedMiddlewares[] = $authMw;
                }
            }

            if ($domain->rate_limit_avg && (int) $domain->rate_limit_avg > 0) {
                $avg = (int) $domain->rate_limit_avg;
                $burst = max($avg, (int) ($domain->rate_limit_burst ?: $avg * 2));
                $rlMw = "{$routerBase}-dyn-ratelimit";
                $middlewares[$rlMw] = [
                    'rateLimit' => [
                        'average' => $avg,
                        'burst' => $burst,
                    ],
                ];
                $sharedMiddlewares[] = $rlMw;
            }

            $allowlist = is_array($domain->ip_allowlist) ? array_values(array_filter(array_map('trim', $domain->ip_allowlist))) : [];
            if ($allowlist !== []) {
                $ipMw = "{$routerBase}-dyn-ipallow";
                $middlewares[$ipMw] = [
                    'ipAllowList' => [
                        'sourceRange' => $allowlist,
                    ],
                ];
                $sharedMiddlewares[] = $ipMw;
            }

            if ($domain->compression_enabled) {
                $compMw = "{$routerBase}-dyn-compress";
                $middlewares[$compMw] = [
                    'compress' => new \stdClass(),
                ];
                $sharedMiddlewares[] = $compMw;
            }

            $hostRule = $this->hostRule($domain);
            foreach ($routes as $idx => $route) {
                if (! is_array($route)) {
                    continue;
                }
                $path = trim((string) ($route['path'] ?? ''));
                $target = trim((string) ($route['target'] ?? ''));
                if ($path === '' || ! str_starts_with($path, '/') || $target === '') {
                    continue;
                }

                $readTimeout = max(1, min(3600, (int) ($route['read_timeout'] ?? 120)));
                $stripPrefix = (bool) ($route['strip_prefix'] ?? false);
                $passHost = array_key_exists('pass_host_header', $route) ? (bool) $route['pass_host_header'] : true;

                $rName = "{$routerBase}-proxy-{$idx}";
                $sName = "{$rName}-svc";
                $tName = "{$rName}-tr";
                $priority = 100 + strlen($path);
                $rule = "{$hostRule} && PathPrefix(`{$path}`)";

                $routeMiddlewares = $sharedMiddlewares;
                if ($stripPrefix) {
                    $spMw = "{$rName}-strip";
                    $middlewares[$spMw] = [
                        'stripPrefix' => [
                            'prefixes' => [$path],
                        ],
                    ];
                    $routeMiddlewares[] = $spMw;
                }

                $transports[$tName] = [
                    'forwardingTimeouts' => [
                        'responseHeaderTimeout' => "{$readTimeout}s",
                    ],
                ];

                $services[$sName] = [
                    'loadBalancer' => [
                        'passHostHeader' => $passHost,
                        'serversTransport' => $tName,
                        'servers' => [
                            ['url' => $target],
                        ],
                    ],
                ];

                if ($useTls) {
                    $httpsRouter = [
                        'rule' => $rule,
                        'entryPoints' => [$httpsEntrypoint],
                        'service' => $sName,
                        'priority' => $priority,
                    ];
                    if ($routeMiddlewares !== []) {
                        $httpsRouter['middlewares'] = $routeMiddlewares;
                    }
                    if ($hasCustomSsl) {
                        $httpsRouter['tls'] = new \stdClass();
                    } else {
                        $tlsConf = ['certResolver' => $isWildcard ? $dnsResolver : $resolver];
                        if ($isWildcard) {
                            $tlsConf['domains'] = [[
                                'main' => substr($host, 2),
                                'sans' => [$host],
                            ]];
                        }
                        $httpsRouter['tls'] = $tlsConf;
                    }
                    $routers[$rName] = $httpsRouter;

                    $httpRouter = [
                        'rule' => $rule,
                        'entryPoints' => [$httpEntrypoint],
                        'service' => $sName,
                        'priority' => $priority,
                    ];
                    if ($domain->redirect_https) {
                        $httpRouter['middlewares'] = ["{$routerBase}-dyn-https"];
                    } elseif ($routeMiddlewares !== []) {
                        $httpRouter['middlewares'] = $routeMiddlewares;
                    }
                    $routers["{$rName}-http"] = $httpRouter;
                } else {
                    $httpRouter = [
                        'rule' => $rule,
                        'entryPoints' => [$httpEntrypoint],
                        'service' => $sName,
                        'priority' => $priority,
                    ];
                    if ($routeMiddlewares !== []) {
                        $httpRouter['middlewares'] = $routeMiddlewares;
                    }
                    $routers[$rName] = $httpRouter;
                }
            }

            if ($routers !== []) {
                $http = [
                    'routers' => $routers,
                    'services' => $services,
                    'serversTransports' => $transports,
                ];
                if ($middlewares !== []) {
                    $http['middlewares'] = $middlewares;
                }
                $config['http'] = $http;
            }
        }

        if ($config === []) {
            return null;
        }

        return Yaml::dump($config, 8, 2, Yaml::DUMP_OBJECT_AS_MAP);
    }
}
