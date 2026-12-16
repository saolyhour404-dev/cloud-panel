<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\User;
use App\Services\SourceManager;
use App\Services\TarService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;
use ZipArchive;

class ProjectFilesTest extends TestCase
{
    use RefreshDatabase;

    private function setupProject(): Project
    {
        Sanctum::actingAs(User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]));
        $node = Node::create([
            'name' => 'files-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('f', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);
        $project = Project::findOrFail($this->postJson('/api/projects', [
            'name' => 'Files Project',
            'type' => 'application',
            'runtime' => 'static',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/',
            'node_id' => $node->id,
        ])->assertCreated()->json('data.id'));

        return $project;
    }

    public function test_missing_folder_returns_404_not_502_and_legacy_data_path_maps_to_volume_root(): void
    {
        $project = $this->setupProject();
        $rootEntry = ['name' => 'index.html', 'path' => 'index.html', 'type' => 'file', 'size' => 12, 'mode' => '0644', 'modified_at' => null, 'mime_type' => 'text/html'];
        Http::fake(function ($request) use ($rootEntry) {
            $query = [];
            parse_str((string) parse_url($request->url(), PHP_URL_QUERY), $query);
            $path = (string) ($query['path'] ?? '');
            if ($path === 'data') {
                return Http::response(['message' => 'The requested file or folder was not found', 'code' => 'not_found'], 404);
            }
            if ($path === 'missing-folder') {
                return Http::response(['message' => 'The requested file or folder was not found', 'code' => 'not_found'], 404);
            }

            return Http::response(['data' => [$rootEntry]], 200);
        });

        // Legacy/container-style path=data falls back to the volume root.
        $this->getJson("/api/projects/{$project->id}/files?path=data")
            ->assertOk()
            ->assertJsonPath('meta.path', '')
            ->assertJsonPath('data.0.name', 'index.html');

        // A genuinely missing folder is a clean 404, never a gateway 502.
        $this->getJson("/api/projects/{$project->id}/files?path=missing-folder")
            ->assertStatus(404)
            ->assertJsonPath('code', 'file_not_found');

        // Root listing works normally.
        $this->getJson("/api/projects/{$project->id}/files")
            ->assertOk()
            ->assertJsonPath('data.0.path', 'index.html');
    }

    public function test_uploading_zip_source_syncs_project_files_to_volume_and_assigns_node(): void
    {
        Sanctum::actingAs(User::factory()->create(['email' => 'sync@example.com', 'is_admin' => true]));
        $node = Node::create([
            'name' => 'sync-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('s', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);

        // Create ZIP project without assigning a node yet.
        $project = Project::findOrFail($this->postJson('/api/projects', [
            'name' => 'Synced App',
            'type' => 'application',
            'runtime' => 'auto',
            'deployment_method' => 'zip',
            'port' => 3000,
            'health_path' => '/',
        ])->assertCreated()->json('data.id'));

        $this->assertNull($project->node_id);

        $syncCalled = false;
        $syncUrl = '';
        Http::fake(function ($request) use (&$syncCalled, &$syncUrl) {
            if ($request->method() === 'POST' && str_contains($request->url(), '/sync-tar')) {
                $syncCalled = true;
                $syncUrl = $request->url();

                return Http::response(['data' => ['synced' => true]], 200);
            }

            return Http::response(['data' => []], 200);
        });

        $zipPath = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-sync-test-'.bin2hex(random_bytes(4)).'.zip';
        $zip = new ZipArchive();
        $zip->open($zipPath, ZipArchive::CREATE | ZipArchive::OVERWRITE);
        $zip->addFromString('myapp/index.html', '<h1>Hello Sync</h1>');
        $zip->addFromString('myapp/package.json', json_encode(['name' => 'demo', 'scripts' => ['start' => 'node server.js']]));
        $zip->addFromString('myapp/server.js', 'console.log("hi");');
        $zip->close();

        try {
            $upload = new UploadedFile($zipPath, 'myapp.zip', 'application/zip', null, true);
            $res = $this->post("/api/projects/{$project->id}/source", ['source' => $upload])
                ->assertOk()
                ->assertJsonPath('data.uploaded', true)
                ->assertJsonPath('data.files_synced', true);

            $this->assertTrue($syncCalled, 'Expected agent /sync-tar endpoint to be called on ZIP upload');
            $this->assertStringContainsString('/v1/volumes/'.$project->volumeName().'/sync-tar', $syncUrl);
            $this->assertSame($node->id, $project->fresh()->node_id);
        } finally {
            @unlink($zipPath);
        }
    }

    public function test_deploy_from_files_exports_volume_and_queues_deployment_for_git_and_zip_projects(): void
    {
        Queue::fake();
        Sanctum::actingAs(User::factory()->create(['email' => 'edit@example.com', 'is_admin' => true]));
        $node = Node::create([
            'name' => 'edit-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('e', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);

        // Build a real .tar.gz fixture representing exported volume files.
        $tmpDir = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-export-src-'.bin2hex(random_bytes(4));
        $tarPath = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-export-'.bin2hex(random_bytes(4)).'.tar.gz';
        File::ensureDirectoryExists($tmpDir, 0775, true);
        file_put_contents($tmpDir.'/index.html', '<h1>Edited in Files Tab</h1>');
        app(TarService::class)->archiveDirectory($tmpDir, $tarPath);
        $tarBytes = file_get_contents($tarPath);

        Http::fake([
            '*/v1/volumes/*/backup/export' => Http::response($tarBytes, 200, ['Content-Type' => 'application/gzip']),
        ]);

        try {
            // 1. Git project can deploy edited files without losing its repo_url!
            $gitProject = Project::findOrFail($this->postJson('/api/projects', [
                'name' => 'Git Edited App',
                'type' => 'application',
                'runtime' => 'static',
                'deployment_method' => 'github',
                'repo_url' => 'https://github.com/example/demo.git',
                'repo_branch' => 'main',
                'port' => 8080,
                'health_path' => '/',
                'node_id' => $node->id,
            ])->assertCreated()->json('data.id'));

            $depId = $this->postJson("/api/projects/{$gitProject->id}/deploy-from-files")
                ->assertStatus(202)
                ->json('data.id');

            $deployment = ProjectDeployment::findOrFail($depId);
            $this->assertTrue((bool) ($deployment->meta['from_files'] ?? false));
            $override = (string) ($deployment->meta['source_archive_override'] ?? '');
            $this->assertNotEmpty($override);
            $this->assertFileExists($override);

            // Verify SourceManager prepares the edited index.html from the override archive.
            $prepared = app(SourceManager::class)->prepare($gitProject->fresh(), $override);
            $this->assertSame('files', $prepared['source']);
            $this->assertSame('<h1>Edited in Files Tab</h1>', file_get_contents($prepared['workspace'].'/index.html'));
            File::deleteDirectory(dirname($prepared['workspace']));
            @unlink($override);

            // 2. Prebuilt image projects are rejected cleanly with 422.
            $imgProject = Project::findOrFail($this->postJson('/api/projects', [
                'name' => 'Prebuilt Image App',
                'type' => 'application',
                'runtime' => 'image',
                'deployment_method' => 'image',
                'image' => 'nginx:alpine',
                'port' => 80,
                'health_path' => '/',
                'node_id' => $node->id,
            ])->assertCreated()->json('data.id'));

            $this->postJson("/api/projects/{$imgProject->id}/deploy-from-files")
                ->assertStatus(422)
                ->assertJsonValidationErrors(['files']);
        } finally {
            File::deleteDirectory($tmpDir);
            @unlink($tarPath);
        }
    }
}
