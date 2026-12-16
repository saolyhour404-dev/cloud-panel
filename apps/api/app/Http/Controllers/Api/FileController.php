<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\GameServer;
use App\Models\Node;
use App\Models\Project;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Validation\ValidationException;

/**
 * File manager for project and game-server persistent volumes. Every operation
 * is restricted to one named Docker volume and proxied through the node agent;
 * the browser never chooses a host path or talks to Docker.
 */
class FileController extends Controller
{
    // ---- Project endpoints --------------------------------------------

    public function projectIndex(Project $project, Request $request): JsonResponse
    {
        return $this->listFiles($this->projectTarget($project), $request);
    }

    public function projectContent(Project $project, Request $request): JsonResponse
    {
        return $this->readContent($this->projectTarget($project), $request);
    }

    public function projectSave(Project $project, Request $request): JsonResponse
    {
        return $this->saveContent($this->projectTarget($project), $request);
    }

    public function projectUpload(Project $project, Request $request): JsonResponse
    {
        return $this->uploadFile($this->projectTarget($project), $request);
    }

    public function projectDownload(Project $project, Request $request): Response
    {
        return $this->download($this->projectTarget($project), $request);
    }

    public function projectMkdir(Project $project, Request $request): JsonResponse
    {
        return $this->mkdir($this->projectTarget($project), $request);
    }

    public function projectDelete(Project $project, Request $request): JsonResponse
    {
        return $this->deletePath($this->projectTarget($project), $request);
    }

    public function projectMove(Project $project, Request $request): JsonResponse
    {
        return $this->move($this->projectTarget($project), $request);
    }

    public function projectChmod(Project $project, Request $request): JsonResponse
    {
        return $this->chmod($this->projectTarget($project), $request);
    }

    public function projectUnzip(Project $project, Request $request): JsonResponse
    {
        return $this->unzip($this->projectTarget($project), $request);
    }

    public function projectZipUpload(Project $project, Request $request): JsonResponse
    {
        return $this->zipUpload($this->projectTarget($project), $request);
    }

    // ---- Game server endpoints ----------------------------------------

    public function gameIndex(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->listFiles($this->gameTarget($gameServer), $request);
    }

    public function gameContent(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->readContent($this->gameTarget($gameServer), $request);
    }

    public function gameSave(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->saveContent($this->gameTarget($gameServer), $request);
    }

    public function gameUpload(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->uploadFile($this->gameTarget($gameServer), $request);
    }

    public function gameDownload(GameServer $gameServer, Request $request): Response
    {
        return $this->download($this->gameTarget($gameServer), $request);
    }

    public function gameMkdir(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->mkdir($this->gameTarget($gameServer), $request);
    }

    public function gameDelete(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->deletePath($this->gameTarget($gameServer), $request);
    }

    public function gameMove(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->move($this->gameTarget($gameServer), $request);
    }

    public function gameChmod(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->chmod($this->gameTarget($gameServer), $request);
    }

    public function gameUnzip(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->unzip($this->gameTarget($gameServer), $request);
    }

    public function gameZipUpload(GameServer $gameServer, Request $request): JsonResponse
    {
        return $this->zipUpload($this->gameTarget($gameServer), $request);
    }

    // ---- Shared implementation ----------------------------------------

    /** @return array{node: Node, volume: string, subject: Model, label: string} */
    protected function projectTarget(Project $project): array
    {
        $project->loadMissing('node');
        $node = $project->node;
        if (! $node) {
            throw ValidationException::withMessages(['files' => ['The project has no node assigned. Deploy it first.']]);
        }
        if (! $node->isHealthy()) {
            throw ValidationException::withMessages(['files' => ["Node {$node->name} is not available."]]);
        }

        return ['node' => $node, 'volume' => $project->volumeName(), 'subject' => $project, 'label' => $project->name];
    }

    /** @return array{node: Node, volume: string, subject: Model, label: string} */
    protected function gameTarget(GameServer $gameServer): array
    {
        $gameServer->loadMissing('node');
        $node = $gameServer->node;
        if (! $node) {
            throw ValidationException::withMessages(['files' => ['The game server has no node assigned.']]);
        }
        if (! $node->isHealthy()) {
            throw ValidationException::withMessages(['files' => ["Node {$node->name} is not available."]]);
        }
        $volume = $gameServer->volume_name ?: 'cp-game-'.$gameServer->id.'-data';

        return ['node' => $node, 'volume' => $volume, 'subject' => $gameServer, 'label' => $gameServer->name];
    }

    protected function agentFor(array $target): AgentClient
    {
        return AgentClient::for($target['node']);
    }

    protected function listFiles(array $target, Request $request): JsonResponse
    {
        $path = trim(str_replace('\\', '/', (string) $request->query('path', '')), '/');
        $endpoint = '/v1/volumes/'.rawurlencode($target['volume']).'/files';
        try {
            $entries = $this->agentFor($target)->request('GET', $endpoint, ['path' => $path]);
        } catch (AgentException $e) {
            // The persistent volume is mounted at /data inside workloads, so older links or
            // bookmarks may ask for path=data. If no real "data" folder exists inside the
            // volume, transparently serve the volume root instead of failing.
            if ($e->status === 404 && in_array($path, ['data', '/data'], true)) {
                $entries = $this->agentFor($target)->request('GET', $endpoint, ['path' => '']);
                $path = '';
            } elseif ($e->status === 404 && $path !== '') {
                throw new AgentException(
                    message: "The folder [{$path}] does not exist in this volume. Return to the root folder and try again.",
                    status: 404,
                    errorCode: 'file_not_found',
                );
            } else {
                throw $e;
            }
        }

        return response()->json(['data' => $entries, 'meta' => ['path' => $path, 'volume' => $target['volume']]]);
    }

    protected function readContent(array $target, Request $request): JsonResponse
    {
        $path = (string) $request->query('path', '');
        if ($path === '') {
            throw ValidationException::withMessages(['path' => ['A file path is required.']]);
        }
        $response = $this->agentFor($target)->rawGet('/v1/volumes/'.rawurlencode($target['volume']).'/files/content', ['path' => $path]);
        $bytes = $response->body();
        $isText = ! str_contains($bytes, "\0") && mb_check_encoding($bytes, 'UTF-8');

        return response()->json(['data' => [
            'name' => basename(str_replace('\\', '/', $path)),
            'path' => $path,
            'content' => $isText ? $bytes : null,
            'size' => strlen($bytes),
            'mime' => $response->header('Content-Type') ?: 'application/octet-stream',
            'editable' => $isText,
        ]]);
    }

    protected function saveContent(array $target, Request $request): JsonResponse
    {
        $data = $request->validate([
            'path' => ['required', 'string', 'max:1024'],
            'content' => ['present', 'nullable', 'string', 'max:5242880'],
        ]);
        $content = (string) ($data['content'] ?? '');
        $this->agentFor($target)->uploadContents('PUT', '/v1/volumes/'.rawurlencode($target['volume']).'/files', ['path' => $data['path']], $content, 60, 'application/octet-stream');
        ActivityLogger::log('file.saved', "File {$data['path']} saved in {$target['label']}", $target['subject'], ['path' => $data['path'], 'size' => strlen($content)]);

        return response()->json(['data' => ['saved' => true, 'path' => $data['path'], 'size' => strlen($content)]]);
    }

    protected function uploadFile(array $target, Request $request): JsonResponse
    {
        $request->validate([
            'file' => ['required', 'file', 'max:102400'], // 100 MB in KB
            'path' => ['sometimes', 'nullable', 'string', 'max:900'],
        ]);
        $file = $request->file('file');
        $name = basename(str_replace('\\', '/', (string) $file->getClientOriginalName()));
        if ($name === '' || $name === '.' || $name === '..' || strlen($name) > 255 || str_starts_with($name, '.cloud-panel-tmp')) {
            throw ValidationException::withMessages(['file' => ['Invalid file name.']]);
        }
        $dir = trim(str_replace('\\', '/', (string) $request->input('path', '')), '/');
        $targetPath = $dir === '' ? $name : $dir.'/'.$name;
        $realPath = $file->getRealPath();
        if (! $realPath || ! is_file($realPath)) {
            throw ValidationException::withMessages(['file' => ['Unable to read uploaded file.']]);
        }
        $size = (int) filesize($realPath);
        $this->agentFor($target)->uploadFile('PUT', '/v1/volumes/'.rawurlencode($target['volume']).'/files', ['path' => $targetPath], $realPath, 300);
        ActivityLogger::log('file.uploaded', "File {$targetPath} uploaded to {$target['label']}", $target['subject'], ['path' => $targetPath, 'size' => $size]);

        return response()->json(['data' => ['uploaded' => true, 'path' => $targetPath, 'size' => $size]], 201);
    }

    protected function download(array $target, Request $request): Response
    {
        $path = (string) $request->query('path', '');
        $response = $this->agentFor($target)->rawGet('/v1/volumes/'.rawurlencode($target['volume']).'/files/download', ['path' => $path], 300);
        $archiveName = ($path !== '' ? basename($path) : ($target['subject'] instanceof GameServer ? 'game-server' : 'project')).'.zip';
        ActivityLogger::log('file.downloaded', "Archive downloaded from {$target['label']}", $target['subject'], ['path' => $path]);

        return response($response->body(), 200, [
            'Content-Type' => 'application/zip',
            'Content-Disposition' => 'attachment; filename="'.preg_replace('/[^A-Za-z0-9._-]/', '_', $archiveName).'"',
            'Content-Length' => (string) strlen($response->body()),
        ]);
    }

    protected function mkdir(array $target, Request $request): JsonResponse
    {
        $data = $request->validate(['path' => ['required', 'string', 'max:1024']]);
        $this->agentFor($target)->request('POST', '/v1/volumes/'.rawurlencode($target['volume']).'/files/mkdir', json: ['path' => $data['path']]);
        ActivityLogger::log('file.folder_created', "Folder {$data['path']} created in {$target['label']}", $target['subject'], ['path' => $data['path']]);

        return response()->json(['data' => ['created' => true, 'path' => $data['path']]], 201);
    }

    protected function deletePath(array $target, Request $request): JsonResponse
    {
        $data = $request->validate(['path' => ['required', 'string', 'max:1024']]);
        $this->agentFor($target)->request('POST', '/v1/volumes/'.rawurlencode($target['volume']).'/files/delete', json: ['path' => $data['path']]);
        ActivityLogger::log('file.deleted', "Path {$data['path']} deleted from {$target['label']}", $target['subject'], ['path' => $data['path']]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    protected function move(array $target, Request $request): JsonResponse
    {
        $data = $request->validate([
            'from' => ['required', 'string', 'max:1024'],
            'to' => ['required', 'string', 'max:1024'],
        ]);
        $this->agentFor($target)->request('POST', '/v1/volumes/'.rawurlencode($target['volume']).'/files/move', json: $data);
        ActivityLogger::log('file.moved', "Path {$data['from']} moved to {$data['to']} in {$target['label']}", $target['subject'], $data);

        return response()->json(['data' => ['moved' => true]]);
    }

    protected function chmod(array $target, Request $request): JsonResponse
    {
        $data = $request->validate([
            'path' => ['required', 'string', 'max:1024'],
            'mode' => ['required', 'string', 'regex:/^[0-7]{3,4}$/'],
        ]);
        $this->agentFor($target)->request('POST', '/v1/volumes/'.rawurlencode($target['volume']).'/files/chmod', json: $data);
        ActivityLogger::log('file.permissions_changed', "Permissions changed on {$data['path']} in {$target['label']}", $target['subject'], $data);

        return response()->json(['data' => ['updated' => true]]);
    }

    protected function unzip(array $target, Request $request): JsonResponse
    {
        $data = $request->validate([
            'archive' => ['required', 'string', 'max:1024'],
            'destination' => ['sometimes', 'nullable', 'string', 'max:1024'],
        ]);
        $this->agentFor($target)->request('POST', '/v1/volumes/'.rawurlencode($target['volume']).'/files/unzip', json: ['archive' => $data['archive'], 'destination' => $data['destination'] ?? '']);
        ActivityLogger::log('file.extracted', "Archive {$data['archive']} extracted in {$target['label']}", $target['subject'], ['archive' => $data['archive'], 'destination' => $data['destination'] ?? '']);

        return response()->json(['data' => ['extracted' => true]]);
    }

    protected function zipUpload(array $target, Request $request): JsonResponse
    {
        $request->validate([
            'file' => ['required', 'file', 'max:102400'],
            'destination' => ['sometimes', 'nullable', 'string', 'max:1024'],
        ]);
        $file = $request->file('file');
        if (strtolower($file->getClientOriginalExtension()) !== 'zip') {
            throw ValidationException::withMessages(['file' => ['Upload a .zip archive.']]);
        }
        $bytes = file_get_contents($file->getRealPath());
        if ($bytes === false) {
            throw ValidationException::withMessages(['file' => ['Unable to read uploaded archive.']]);
        }
        // Validate locally first so obviously unsafe archives never reach a node.
        $tmp = tempnam(sys_get_temp_dir(), 'cpzip');
        $checkDir = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cpzip-check-'.bin2hex(random_bytes(8));
        file_put_contents($tmp, $bytes);
        try {
            app(\App\Services\SourceManager::class)->extractZip($tmp, $checkDir);
        } catch (\Throwable $e) {
            throw ValidationException::withMessages(['file' => ['Archive rejected: '.$e->getMessage()]]);
        } finally {
            @unlink($tmp);
            \Illuminate\Support\Facades\File::deleteDirectory($checkDir);
        }
        $this->agentFor($target)->request('POST', '/v1/volumes/'.rawurlencode($target['volume']).'/files/zip-upload', json: [
            'destination' => $request->input('destination') ?? '',
            'content_base64' => base64_encode($bytes),
        ], timeout: 600);
        ActivityLogger::log('file.archive_uploaded', "ZIP archive extracted in {$target['label']}", $target['subject'], ['size' => strlen($bytes)]);

        return response()->json(['data' => ['extracted' => true]]);
    }
}
