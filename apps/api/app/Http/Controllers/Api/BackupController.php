<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Backup;
use App\Models\DatabaseInstance;
use App\Models\GameServer;
use App\Models\Project;
use App\Services\ActivityLogger;
use App\Services\BackupService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;
use Symfony\Component\HttpFoundation\StreamedResponse;

class BackupController extends Controller
{
    public function __construct(private readonly BackupService $backups) {}

    public function index(Request $request): JsonResponse
    {
        $query = Backup::with(['project:id,name,slug', 'database:id,name,engine', 'gameServer:id,name']);
        foreach (['type', 'status', 'project_id', 'database_instance_id', 'game_server_id'] as $filter) {
            if ($request->query($filter)) {
                $query->where($filter, $request->query($filter));
            }
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where('name', 'like', "%{$search}%");
        }
        $paginator = $query->orderByDesc('created_at')->paginate(min(50, max(5, (int) $request->query('per_page', 15))));

        return response()->json([
            'data' => $paginator->items(),
            'meta' => [
                'current_page' => $paginator->currentPage(),
                'last_page' => $paginator->lastPage(),
                'per_page' => $paginator->perPage(),
                'total' => $paginator->total(),
            ],
            'links' => ['next' => $paginator->nextPageUrl(), 'prev' => $paginator->previousPageUrl()],
        ]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'type' => ['required', Rule::in(['project', 'database', 'game_server', 'configuration'])],
            'project_id' => ['required_if:type,project', 'nullable', 'uuid', 'exists:projects,id'],
            'database_instance_id' => ['required_if:type,database', 'nullable', 'uuid', 'exists:database_instances,id'],
            'game_server_id' => ['required_if:type,game_server', 'nullable', 'uuid', 'exists:game_servers,id'],
        ]);
        $backup = match ($data['type']) {
            'project' => $this->guardDuplicate('project_id', $data['project_id'] ?? null, fn () => $this->backups->startProject(Project::findOrFail($data['project_id']), 'manual')),
            'database' => $this->guardDuplicate('database_instance_id', $data['database_instance_id'] ?? null, fn () => $this->backups->startDatabase(DatabaseInstance::findOrFail($data['database_instance_id']), 'manual')),
            'game_server' => $this->guardDuplicate('game_server_id', $data['game_server_id'] ?? null, fn () => $this->backups->startGameServer(GameServer::findOrFail($data['game_server_id']), 'manual')),
            'configuration' => $this->backups->startConfiguration('manual'),
        };
        ActivityLogger::log('backup.queued', "Backup queued: {$backup->name}", null, ['backup_id' => $backup->id, 'type' => $backup->type]);

        return response()->json(['data' => $backup, 'message' => 'Backup started. The status updates as the archive is created and verified.'], 202);
    }

    protected function guardDuplicate(string $column, ?string $id, callable $callback): Backup
    {
        if (Backup::where($column, $id)->whereIn('status', ['pending', 'running'])->exists()) {
            throw ValidationException::withMessages(['backup' => ['A backup for this resource is already in progress.']]);
        }

        return $callback();
    }

    public function show(Backup $backup): JsonResponse
    {
        return response()->json(['data' => $backup->load(['project:id,name,slug', 'database:id,name,engine', 'gameServer:id,name'])]);
    }

    public function restore(Backup $backup): JsonResponse
    {
        if (! in_array($backup->type, ['project', 'game_server', 'database'], true)) {
            throw ValidationException::withMessages(['backup' => ['Configuration backups are portable exports and cannot be restored automatically. Download the JSON and follow the restore guide.']]);
        }
        if ($backup->status !== 'completed' || ! $backup->filename) {
            throw ValidationException::withMessages(['backup' => ['Only completed backups can be restored.']]);
        }
        if ((! $backup->project_id && $backup->type === 'project') || (! $backup->database_instance_id && $backup->type === 'database') || (! $backup->game_server_id && $backup->type === 'game_server')) {
            throw ValidationException::withMessages(['backup' => ['The original resource no longer exists. Recreate it before restoring this backup.']]);
        }
        if (! Storage::disk('backups')->exists($backup->filename)) {
            throw ValidationException::withMessages(['backup' => ['The backup archive is missing from backup storage.']]);
        }
        $backup->update(['status' => 'restoring', 'error_message' => null]);
        \App\Jobs\RestoreBackupJob::dispatch($backup->id);
        ActivityLogger::log('backup.restore_started', "Restore started from backup: {$backup->name}", $backup->project ?? $backup->database ?? $backup->gameServer, ['backup_id' => $backup->id]);

        return response()->json(['data' => $backup->fresh(), 'message' => 'Restore started. Running workloads will be restarted as part of the restore.'], 202);
    }

    public function download(Backup $backup): StreamedResponse
    {
        if (! $backup->filename || ! Storage::disk('backups')->exists($backup->filename)) {
            abort(404, 'Backup archive not found.');
        }
        ActivityLogger::log('backup.downloaded', "Backup downloaded: {$backup->name}", $backup->project ?? $backup->database ?? $backup->gameServer, ['backup_id' => $backup->id]);
        $extension = str_ends_with(strtolower($backup->filename), '.tar.gz')
            ? 'tar.gz'
            : pathinfo($backup->filename, PATHINFO_EXTENSION);
        $base = preg_replace('/[^A-Za-z0-9._-]+/', '-', $backup->name) ?: 'backup';
        $name = $base.'-'.substr($backup->id, 0, 8).'.'.$extension;

        return Storage::disk('backups')->download($backup->filename, $name);
    }

    public function verify(Backup $backup): JsonResponse
    {
        if (! $backup->filename || ! Storage::disk('backups')->exists($backup->filename)) {
            throw ValidationException::withMessages(['backup' => ['Backup archive is missing from storage.']]);
        }
        $stream = Storage::disk('backups')->readStream($backup->filename);
        if (! $stream) {
            throw ValidationException::withMessages(['backup' => ['Unable to read backup archive.']]);
        }
        $ctx = hash_init('sha256');
        while (! feof($stream)) {
            hash_update($ctx, (string) fread($stream, 1048576));
        }
        fclose($stream);
        $hash = hash_final($ctx);
        if ($backup->checksum && ! hash_equals($backup->checksum, $hash)) {
            $backup->update(['error_message' => 'Checksum mismatch detected during verification.', 'verified_at' => null]);
            throw ValidationException::withMessages(['backup' => ['Checksum mismatch. The backup archive is corrupted; do not restore it.']]);
        }
        $backup->update(['verified_at' => now(), 'error_message' => null, 'checksum' => $hash]);
        ActivityLogger::log('backup.verified', "Backup verified: {$backup->name}", $backup->project ?? $backup->database ?? $backup->gameServer, ['backup_id' => $backup->id]);

        return response()->json(['data' => $backup->fresh(), 'message' => 'Checksum verified successfully.']);
    }

    public function destroy(Backup $backup): JsonResponse
    {
        try {
            $this->backups->deleteBackup($backup);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['backup' => [$e->getMessage()]]);
        }

        return response()->json(['data' => ['deleted' => true]]);
    }
}
