<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\CloudflareAccount;
use App\Models\DnsRecord;
use App\Services\ActivityLogger;
use App\Services\CloudflareService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class CloudflareController extends Controller
{
    public function __construct(private readonly CloudflareService $cloudflare) {}

    public function index(): JsonResponse
    {
        return response()->json(['data' => CloudflareAccount::orderBy('name')->get()]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:100'],
            'account_email' => ['sometimes', 'nullable', 'email', 'max:255'],
            'api_token' => ['required', 'string', 'min:20', 'max:500'],
        ]);
        $account = CloudflareAccount::create([
            'name' => $data['name'],
            'account_email' => $data['account_email'] ?? null,
            'api_token' => trim($data['api_token']),
            'token_last_four' => substr(trim($data['api_token']), -4),
            'status' => 'unverified',
        ]);
        $ok = $this->cloudflare->verifyAccount($account);
        ActivityLogger::log('cloudflare.account_created', "Cloudflare account {$account->name} connected", $account, ['verified' => $ok]);

        return response()->json([
            'data' => $account->fresh(),
            'message' => $ok ? 'Cloudflare token verified with scoped permissions.' : ($account->fresh()->last_error ?: 'Cloudflare token could not be verified.'),
        ], 201);
    }

    public function verify(CloudflareAccount $account): JsonResponse
    {
        $ok = $this->cloudflare->verifyAccount($account);

        return response()->json([
            'data' => $account->fresh(),
            'message' => $ok ? 'Token is active.' : ($account->fresh()->last_error ?: 'Token verification failed.'),
        ]);
    }

    public function destroy(CloudflareAccount $account): JsonResponse
    {
        if ($account->domains()->exists()) {
            throw ValidationException::withMessages(['cloudflare' => ['Remove or reassign the domains using this account before deleting it.']]);
        }
        $name = $account->name;
        $account->delete();
        ActivityLogger::log('cloudflare.account_deleted', "Cloudflare account {$name} disconnected", null, ['name' => $name]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function zones(CloudflareAccount $account): JsonResponse
    {
        return response()->json(['data' => $this->cloudflare->zones($account)]);
    }

    public function remoteRecords(CloudflareAccount $account, string $zone): JsonResponse
    {
        $zoneInfo = $this->cloudflare->findZone($account, $zone);
        $remote = $this->cloudflare->listRemoteRecords($account, $zone);
        $records = [];
        foreach ($remote as $item) {
            if (empty($item['id'])) {
                continue;
            }
            $record = DnsRecord::firstOrNew(['cloudflare_record_id' => $item['id']]);
            $record->fill([
                'cloudflare_account_id' => $account->id,
                'zone_id' => $zone,
                'type' => $item['type'],
                'name' => $item['name'],
                'content' => $item['content'],
                'ttl' => (int) ($item['ttl'] ?? 1),
                'proxied' => (bool) ($item['proxied'] ?? false),
                'status' => 'active',
                'synced_at' => now(),
                'last_error' => null,
            ]);
            if (! $record->exists) {
                $record->domain_id = null;
            }
            $record->save();
            $record->setAttribute('zone_name', $zoneInfo['name']);
            $records[] = $record;
        }

        return response()->json(['data' => $records]);
    }

    public function storeRecord(Request $request, CloudflareAccount $account): JsonResponse
    {
        $data = $request->validate([
            'zone_id' => ['required', 'string', 'max:64'],
            'type' => ['required', Rule::in(['A', 'AAAA', 'CNAME', 'TXT'])],
            'name' => ['required', 'string', 'max:255'],
            'content' => ['required', 'string', 'max:2048'],
            'ttl' => ['sometimes', 'integer'],
            'proxied' => ['sometimes', 'boolean'],
        ]);
        $zone = $this->cloudflare->findZone($account, $data['zone_id']);
        $record = $this->cloudflare->createRecord($account, $zone['id'], $zone['name'], $data);
        ActivityLogger::log('dns.record_created', "DNS {$record->type} record created for {$record->name}", $record, ['zone' => $zone['name'], 'type' => $record->type, 'name' => $record->name]);

        return response()->json(['data' => $record], 201);
    }

    public function updateRecord(Request $request, DnsRecord $record): JsonResponse
    {
        $data = $request->validate([
            'type' => ['sometimes', Rule::in(['A', 'AAAA', 'CNAME', 'TXT'])],
            'name' => ['sometimes', 'string', 'max:255'],
            'content' => ['sometimes', 'string', 'max:2048'],
            'ttl' => ['sometimes', 'integer'],
            'proxied' => ['sometimes', 'boolean'],
        ]);
        $account = $record->cloudflareAccount;
        if (! $account) {
            throw ValidationException::withMessages(['record' => ['This DNS record is not linked to a Cloudflare account.']]);
        }
        $zone = $this->cloudflare->findZone($account, $record->zone_id);
        $record->fill($data);
        $this->cloudflare->pushRecord($record, $account, $zone['name']);
        ActivityLogger::log('dns.record_updated', "DNS record {$record->name} updated", $record, ['type' => $record->type, 'name' => $record->name]);

        return response()->json(['data' => $record->fresh()]);
    }

    public function destroyRecord(DnsRecord $record): JsonResponse
    {
        $name = $record->name;
        $this->cloudflare->deleteRemoteRecord($record);
        $record->delete();
        ActivityLogger::log('dns.record_deleted', "DNS record {$name} deleted", null, ['name' => $name]);

        return response()->json(['data' => ['deleted' => true]]);
    }
}
