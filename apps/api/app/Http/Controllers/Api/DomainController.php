<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\CloudflareAccount;
use App\Models\Domain;
use App\Models\Project;
use App\Services\ActivityLogger;
use App\Services\CloudflareService;
use App\Services\DeploymentService;
use App\Services\DomainService;
use App\Services\TraefikService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class DomainController extends Controller
{
    public function __construct(
        private readonly DomainService $domains,
        private readonly TraefikService $traefik,
        private readonly CloudflareService $cloudflare,
        private readonly DeploymentService $deployments,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $query = Domain::with(['project:id,name,slug,status,node_id,port,health_path', 'certificate', 'cloudflareAccount:id,name,status', 'dnsRecords'])->withCount('dnsRecords');
        if ($request->query('project_id')) {
            $query->where('project_id', $request->query('project_id'));
        }
        if ($request->query('status')) {
            $query->where('status', $request->query('status'));
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where('host', 'like', "%{$search}%");
        }
        $domains = $query->orderByDesc('created_at')->get()->map(function (Domain $domain) {
            $domain->setAttribute('dns_target_resolved', $this->domains->dnsTargetFor($domain));
            $domain->setAttribute('is_internal', $this->traefik->isInternalHost($domain->host));

            return $domain;
        });

        return response()->json(['data' => $domains]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $this->validateDomain($request, true);
        $project = Project::with('node')->findOrFail($data['project_id']);
        $host = strtolower(rtrim(trim($data['host']), '.'));
        if (Domain::where('host', $host)->exists()) {
            throw ValidationException::withMessages(['host' => ['This domain is already configured on the panel.']]);
        }
        $isInternal = $this->traefik->isInternalHost($host);
        $dnsMode = $isInternal ? 'manual' : ($data['dns_mode'] ?? 'manual');

        $account = null;
        $zoneName = null;
        if ($dnsMode === 'cloudflare') {
            $account = CloudflareAccount::find($data['cloudflare_account_id'] ?? null);
            if (! $account || $account->status !== 'active') {
                throw ValidationException::withMessages(['cloudflare_account_id' => ['Select a connected and verified Cloudflare account.']]);
            }
            if ($isInternal = $this->traefik->isInternalHost($host)) {
                throw ValidationException::withMessages(['host' => ['Internal development domains use manual DNS and never request public certificates.']]);
            }
            $zone = $this->cloudflare->findZone($account, (string) $data['cloudflare_zone_id']);
            $zoneName = $zone['name'];
            if (! str_ends_with($host, '.'.$zoneName) && $host !== $zoneName) {
                throw ValidationException::withMessages(['host' => ["{$host} is not inside the selected Cloudflare zone {$zoneName}."]]);
            }
        }

        $target = $data['dns_target'] ?? null;
        if (! $target) {
            $nodePublic = $project->node?->labels['public_ip'] ?? null;
            $target = $nodePublic ?: app(\App\Services\SettingsService::class)->get('default_dns_target');
        }
        if ($target) {
            $this->assertDnsTarget($target);
        }
        if ($dnsMode === 'cloudflare' && ! $target) {
            throw ValidationException::withMessages(['dns_target' => ['A DNS target (origin IP or hostname) is required for Cloudflare DNS records.']]);
        }

        $domain = Domain::create([
            'project_id' => $project->id,
            'host' => $host,
            'type' => $data['type'] ?? (str_starts_with($host, '*.') ? 'wildcard' : 'custom'),
            'target_port' => $data['target_port'] ?? $project->port,
            'protocol' => $data['protocol'] ?? 'http',
            'redirect_to' => $data['redirect_to'] ?? null,
            'redirect_https' => $data['redirect_https'] ?? true,
            'ssl_enabled' => $isInternal ? false : (bool) ($data['ssl_enabled'] ?? true),
            'path_prefix' => $data['path_prefix'] ?? null,
            'custom_headers' => $data['custom_headers'] ?? [],
            'websocket' => $data['websocket'] ?? true,
            'health_path' => array_key_exists('health_path', $data) ? ($data['health_path'] ?: null) : $project->health_path,
            'verification_token' => Str::random(40),
            'status' => 'pending',
            'dns_mode' => $dnsMode,
            'cloudflare_account_id' => $account?->id,
            'cloudflare_zone_id' => $account ? $data['cloudflare_zone_id'] : null,
            'cloudflare_zone_name' => $zoneName,
            'proxied' => (bool) ($data['proxied'] ?? false),
            'dns_target' => $target,
        ]);

        $message = 'Domain added. Point its DNS record at this server to activate routing and HTTPS.';
        $domain->refresh();
        if ($isInternal) {
            $domain = $this->domains->verify($domain);
            $message = 'Internal development domain is active over HTTP. No public certificate is requested for internal hosts.';
        } elseif ($dnsMode === 'cloudflare') {
            $ok = $this->domains->syncCloudflare($domain);
            $domain->refresh();
            if ($ok) {
                try {
                    $domain = $this->domains->verify($domain->fresh());
                    $message = $domain->ssl_enabled
                        ? 'Domain added, Cloudflare DNS records created and routing activated. Your HTTPS certificate is being issued automatically.'
                        : 'Domain added, Cloudflare DNS records created and routing activated over HTTP.';
                } catch (ValidationException $e) {
                    $domain->refresh();
                    $message = 'Domain added, but verification is pending: '.$domain->error_message;
                }
            } else {
                $message = 'Domain added, but Cloudflare DNS sync failed: '.$domain->error_message;
            }
        } else {
            // If the A/AAAA/CNAME record already points here, activate immediately.
            $propagation = $this->domains->checkPropagation($domain);
            if ($this->domains->routingMatchesTarget($propagation)) {
                try {
                    $domain = $this->domains->verify($domain);
                    $message = $domain->ssl_enabled
                        ? 'Domain added and verified. Routing is active and your HTTPS certificate is being issued automatically.'
                        : 'Domain added and verified. Routing is active over HTTP.';
                } catch (ValidationException $e) {
                    $domain->refresh();
                }
            } elseif ($target) {
                $message = "Domain added. Point {$host} to {$target} (A/AAAA/CNAME record), then click Verify domain to activate routing and request HTTPS.";
            }
        }

        ActivityLogger::log('domain.created', "Domain {$domain->host} added to {$project->name}", $domain, ['project_id' => $project->id, 'dns_mode' => $dnsMode, 'internal' => $isInternal]);

        return response()->json(['data' => $this->detail($domain), 'message' => $message], 201);
    }

    public function show(Domain $domain): JsonResponse
    {
        return response()->json(['data' => $this->detail($domain)]);
    }

    public function update(Request $request, Domain $domain): JsonResponse
    {
        $data = $this->validateDomain($request, false);
        unset($data['host'], $data['project_id']);
        $previous = $domain->only(['dns_mode', 'cloudflare_account_id', 'cloudflare_zone_id', 'dns_target', 'proxied', 'ssl_enabled']);
        $sslBefore = (bool) $domain->ssl_enabled;

        if (array_key_exists('health_path', $data) && $data['health_path'] === '') {
            $data['health_path'] = null;
        }
        $domain->update($data);
        if ((bool) $domain->ssl_enabled !== $sslBefore) {
            if (! $domain->ssl_enabled) {
                $domain->certificate()->delete();
            } elseif ($domain->verified_at) {
                $this->domains->refreshCertificate($domain);
            }
        }

        $dnsChanged = false;
        foreach (['dns_mode', 'cloudflare_account_id', 'cloudflare_zone_id', 'dns_target', 'proxied'] as $key) {
            if ((string) ($previous[$key] ?? '') !== (string) ($domain->{$key} ?? '')) {
                $dnsChanged = true;
            }
        }
        $message = 'Domain updated.';
        if ($dnsChanged && ! $this->traefik->isInternalHost($domain->host)) {
            $domain->update(['verified_at' => null, 'status' => 'pending', 'verification_token' => Str::random(40)]);
            $domain->certificate()->delete();
            $this->domains->removeCloudflareRecords($domain);
            if ($domain->dns_mode === 'cloudflare') {
                $domain->load('cloudflareAccount');
                if (! $domain->cloudflareAccount || $domain->cloudflareAccount->status !== 'active') {
                    throw ValidationException::withMessages(['cloudflare_account_id' => ['Select a connected and verified Cloudflare account.']]);
                }
                $zone = $this->cloudflare->findZone($domain->cloudflareAccount, (string) $domain->cloudflare_zone_id);
                $domain->update(['cloudflare_zone_name' => $zone['name']]);
                $ok = $this->domains->syncCloudflare($domain->fresh());
                $message = $ok ? 'Domain updated and Cloudflare DNS records recreated. Verify the domain again.' : 'Domain updated, but Cloudflare sync failed: '.$domain->fresh()->error_message;
            } else {
                $message = 'Domain updated. Verify the domain again with the new TXT record.';
            }
        } elseif ($domain->status === 'active') {
            $this->deployments->queueRoutingSync($domain->project);
            $message = 'Domain updated. VHost routing changes are being applied without downtime.';
            if ((bool) $domain->ssl_enabled !== $sslBefore) {
                $message = $domain->ssl_enabled
                    ? 'HTTPS enabled. Routing is being updated and a certificate is being requested.'
                    : 'HTTPS disabled. Routing is being updated to serve this domain over HTTP.';
            }
        }
        ActivityLogger::log('domain.updated', "Domain {$domain->host} updated", $domain, ['dns_changed' => $dnsChanged]);
        $domain->refresh();

        return response()->json(['data' => $this->detail($domain), 'message' => $message]);
    }

    public function destroy(Domain $domain): JsonResponse
    {
        $project = $domain->project;
        $host = $domain->host;
        $this->domains->removeCloudflareRecords($domain);
        $domain->delete();
        if ($project) {
            $this->deployments->queueRoutingSync($project);
        }
        ActivityLogger::log('domain.deleted', "Domain {$host} removed", $project, ['host' => $host]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function verify(Domain $domain): JsonResponse
    {
        $domain = $this->domains->verify($domain);
        $message = $this->traefik->isInternalHost($domain->host)
            ? 'Internal domain verified and active over HTTP.'
            : ($domain->ssl_enabled ? 'Domain verified. Routing is being applied and a TLS certificate was requested. Certificate status will update once issued.' : 'Domain verified. Routing is being applied over HTTP.');

        return response()->json(['data' => $this->detail($domain), 'message' => $message]);
    }

    public function ssl(Domain $domain): JsonResponse
    {
        if (! $domain->ssl_enabled) {
            return response()->json(['data' => ['certificate' => null], 'message' => 'HTTPS is disabled for this domain.'], 422);
        }
        if (! $domain->verified_at) {
            throw ValidationException::withMessages(['domain' => ['Verify the domain before checking its certificate status.']]);
        }
        $summary = $this->domains->syncCertificates();
        $domain->refresh()->load('certificate');
        $cert = $domain->certificate;
        $message = match ($cert?->status) {
            'active' => 'Certificate is issued and active.',
            'expiring' => 'Certificate is issued and due for automatic renewal.',
            'expired' => 'Certificate has expired. Check Traefik logs and DNS challenge configuration.',
            'internal' => 'Internal development domains are served over HTTP without a publicly trusted certificate.',
            'pending' => 'Certificate has not been issued yet. Traefik will keep trying; this page updates when ACME succeeds.',
            default => 'Certificate status is unknown.',
        };
        if ($summary['errors'] !== [] && $cert?->status === 'pending') {
            $message .= ' '.implode(' ', array_slice($summary['errors'], 0, 2));
        }

        return response()->json(['data' => ['certificate' => $cert, 'domain' => $domain], 'message' => $message]);
    }

    protected function detail(Domain $domain): array
    {
        $domain->load(['project:id,name,slug,status,node_id,port,health_path', 'project.node:id,name,labels', 'certificate', 'cloudflareAccount:id,name,status', 'dnsRecords', 'cloudflareAccount']);
        $domain->setAttribute('dns_target_resolved', $this->domains->dnsTargetFor($domain));
        $domain->setAttribute('is_internal', $this->traefik->isInternalHost($domain->host));
        $domain->setAttribute('propagation', $this->domains->checkPropagation($domain));
        $domain->setAttribute('dns_instructions', $this->instructions($domain));
        $domain->makeHidden(['cloudflareAccount']);

        return $domain->toArray();
    }

    protected function instructions(Domain $domain): array
    {
        $steps = [];
        $propagation = $this->domains->checkPropagation($domain);
        $target = $propagation['expected'];
        if ($this->traefik->isInternalHost($domain->host)) {
            $steps[] = "Internal domain: add {$domain->host} to your local DNS, hosts file, or split-horizon resolver pointing at this server.";
            $steps[] = 'Traefik serves internal domains over HTTP only; no Let\'s Encrypt certificate is requested.';

            return $steps;
        }
        if ($domain->dns_mode === 'cloudflare') {
            $steps[] = 'Cloudflare mode: routing and TXT verification records are managed through the Cloudflare API.';
            $steps[] = 'Click Verify to activate routing. Traefik requests the certificate automatically after DNS resolves.';
            if ($domain->proxied) {
                $steps[] = 'The record is proxied through Cloudflare (orange cloud). Set SSL/TLS mode to Full (strict) once the origin certificate is issued.';
            }

            return $steps;
        }
        $type = $target ? $this->domains->routingRecordType($target) : 'A';
        $steps[] = 'Create a '.$type.' record: '.$domain->host.' → '.($target ?: 'your server public IP').($domain->host && str_starts_with($domain->host, '*.') ? ' (wildcard host)'.' ' : '');
        if (str_starts_with($domain->host, '*.') || $domain->dns_mode === 'cloudflare') {
            $steps[] = 'Create a TXT record: '.$propagation['txt_name'].' → '.$propagation['txt_value'];
        } else {
            $steps[] = 'Optional TXT ownership record: '.$propagation['txt_name'].' → '.$propagation['txt_value'].' (not needed when the hostname already points at this server).';
        }
        $steps[] = 'Wait for DNS propagation, then click Verify domain. If the hostname resolves here, routing activates immediately.';
        if ($domain->ssl_enabled) {
            $steps[] = 'After verification, Traefik requests a Let\'s Encrypt certificate automatically. HTTPS becomes active once the certificate is issued.';
        }
        if (str_starts_with($domain->host, '*.') && $domain->ssl_enabled) {
            $steps[] = 'Wildcard certificates use the DNS-01 challenge. Configure CF_DNS_API_TOKEN for Traefik with a Cloudflare token that can edit DNS for this zone.';
        }

        return $steps;
    }

    protected function validateDomain(Request $request, bool $creating): array
    {
        $rules = [
            'project_id' => [$creating ? 'required' : 'sometimes', 'uuid', 'exists:projects,id'],
            'host' => [$creating ? 'required' : 'sometimes', 'string', 'max:253'],
            'type' => ['sometimes', Rule::in(['custom', 'subdomain', 'alias', 'wildcard'])],
            'target_port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'protocol' => ['sometimes', Rule::in(['http', 'https', 'ws', 'wss'])],
            'redirect_to' => ['sometimes', 'nullable', 'url:http,https', 'max:500'],
            'redirect_https' => ['sometimes', 'boolean'],
            'ssl_enabled' => ['sometimes', 'boolean'],
            'path_prefix' => ['sometimes', 'nullable', 'string', 'max:200', 'regex:/^\/[a-zA-Z0-9._~\/-]*$/'],
            'custom_headers' => ['sometimes', 'array', 'max:30'],
            'websocket' => ['sometimes', 'boolean'],
            'health_path' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^(\/[a-zA-Z0-9._~!$&\'()*+,;=:@%?\/-]*)?$/'],
            'dns_mode' => ['sometimes', Rule::in(['manual', 'cloudflare'])],
            'cloudflare_account_id' => ['sometimes', 'nullable', 'uuid', 'exists:cloudflare_accounts,id'],
            'cloudflare_zone_id' => ['sometimes', 'nullable', 'string', 'max:64'],
            'proxied' => ['sometimes', 'boolean'],
            'dns_target' => ['sometimes', 'nullable', 'string', 'max:253'],
        ];
        $data = $request->validate($rules);
        if (isset($data['host'])) {
            $host = strtolower(rtrim(trim($data['host']), '.'));
            $valid = preg_match('/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/', $host);
            if (! $valid) {
                throw ValidationException::withMessages(['host' => ['Enter a valid hostname such as app.example.com or *.example.com (no scheme, port or path).']]);
            }
            $data['host'] = $host;
        }
        if (! empty($data['custom_headers'])) {
            $headers = [];
            foreach ($data['custom_headers'] as $name => $value) {
                if (! is_string($name) || ! preg_match('/^[A-Za-z0-9-]{1,64}$/', $name) || ! is_scalar($value)) {
                    throw ValidationException::withMessages(['custom_headers' => ['Header names may contain letters, digits and hyphens only, with scalar values.']]);
                }
                $headers[$name] = str_replace(["\r", "\n"], '', (string) $value);
            }
            $data['custom_headers'] = $headers;
        }
        if (($data['dns_mode'] ?? null) === 'cloudflare' && $creating && (empty($data['cloudflare_account_id']) || empty($data['cloudflare_zone_id']))) {
            throw ValidationException::withMessages(['cloudflare_zone_id' => ['Select a Cloudflare account and zone, or use manual DNS mode.']]);
        }

        return $data;
    }

    protected function assertDnsTarget(string $target): void
    {
        $target = trim($target);
        if (filter_var($target, FILTER_VALIDATE_IP)) {
            return;
        }
        if (! preg_match('/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/', rtrim($target, '.'))) {
            throw ValidationException::withMessages(['dns_target' => ['DNS target must be an IPv4/IPv6 address or a hostname.']]);
        }
    }
}
