<?php

namespace Tests\Feature;

use App\Jobs\InstallModpackJob;
use App\Models\GameServer;
use App\Models\GameServerModpackInstall;
use App\Models\GameTemplate;
use App\Models\ModrinthInstall;
use App\Models\Node;
use App\Models\User;
use Database\Seeders\GameTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;
use ZipArchive;

class ModrinthTest extends TestCase
{
    use RefreshDatabase;

    /** @var array<int, array{path: string, body: string}> */
    private array $uploads = [];

    /** @var string[] */
    private array $deletes = [];

    /** @var array<int, array{method: string, url: string, headers: array<string, array<int, string>>}> */
    private array $modrinthRequests = [];

    /** @var string[] */
    private array $downloadRequests = [];

    /** @var array<string, string> URL => bytes */
    private array $downloadFixtures = [];

    /** @var array<int, array<string, mixed>> */
    private array $agentFiles = [];

    private string $agentLogs = '';

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(GameTemplateSeeder::class);
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
    }

    private function makeServer(string $slug, array $variables = [], array $overrides = []): GameServer
    {
        $node = Node::where('name', 'mc-node')->first();
        if (! $node) {
            $node = Node::create([
                'name' => 'mc-node',
                'hostname' => 'mc-node',
                'agent_url' => 'http://127.0.0.1:9090',
                'agent_token' => str_repeat('m', 48),
                'status' => 'online',
                'roles' => ['game', 'general'],
                'labels' => ['public_ip' => '203.0.113.50'],
                'last_heartbeat_at' => now(),
            ]);
        }
        $template = GameTemplate::where('slug', $slug)->firstOrFail();

        return GameServer::create(array_merge([
            'name' => 'MC '.$slug,
            'node_id' => $node->id,
            'game_template_id' => $template->id,
            'container_name' => 'cp-game-test',
            'volume_name' => 'cp-game-vol',
            'image' => $template->default_image,
            'version' => $template->default_version,
            'status' => 'running',
            'install_status' => 'installed',
            'port' => 25565,
            'host_port' => 25565,
            'variables' => $variables,
        ], $overrides));
    }

    private function fakeHttp(callable $modrinth, ?callable $agent = null): void
    {
        Http::fake(function (Request $request) use ($modrinth, $agent) {
            $url = $request->url();
            if (str_starts_with($url, 'https://api.modrinth.com/')) {
                $this->modrinthRequests[] = ['method' => $request->method(), 'url' => $url, 'headers' => $request->headers()];

                return $modrinth($request);
            }
            if (str_starts_with($url, 'https://cdn.modrinth.com/') || str_starts_with($url, 'https://cdn-raw.modrinth.com/')) {
                $this->downloadRequests[] = $url;

                return array_key_exists($url, $this->downloadFixtures)
                    ? Http::response($this->downloadFixtures[$url], 200)
                    : Http::response('missing', 404);
            }
            if (str_starts_with($url, 'http://127.0.0.1:9090/')) {
                return $agent ? $agent($request) : $this->handleAgent($request);
            }

            return Http::response(['message' => 'unexpected external request: '.$url], 500);
        });
    }

    private function handleAgent(Request $request): mixed
    {
        $url = $request->url();
        $method = $request->method();
        if ($method === 'PUT' && str_contains($url, '/v1/volumes/')) {
            $query = $this->queryOf($url);
            $path = (string) ($query['path'] ?? '');
            $body = $request->body();
            $this->uploads[] = ['path' => $path, 'body' => $body];

            return Http::response(['data' => ['path' => $path, 'size' => strlen($body)]]);
        }
        if ($method === 'POST' && str_contains($url, '/files/delete')) {
            $this->deletes[] = (string) ($request->data()['path'] ?? '');

            return Http::response(['data' => ['deleted' => true]]);
        }
        if ($method === 'GET' && str_contains($url, '/files')) {
            return Http::response(['data' => $this->agentFiles]);
        }
        if (str_contains($url, '/logs')) {
            return Http::response(['data' => ['logs' => $this->agentLogs]]);
        }

        return Http::response(['data' => []]);
    }

    /** @return array{0: string, 1: array<string, mixed>} */
    private function mr(Request $request): array
    {
        $parts = parse_url($request->url());
        $query = [];
        parse_str((string) ($parts['query'] ?? ''), $query);

        return [(string) ($parts['path'] ?? ''), $query];
    }

    /** @return array<string, mixed> */
    private function queryOf(string $url): array
    {
        $query = [];
        parse_str((string) parse_url($url, PHP_URL_QUERY), $query);

        return $query;
    }

    private function fixtureVersion(
        string $id,
        string $projectId,
        array $overrides = [],
        ?string $bytes = null,
        ?string $filename = null,
    ): array {
        $bytes ??= 'jar-bytes-'.$id;
        $filename ??= $projectId.'-'.$id.'.jar';
        $url = 'https://cdn.modrinth.com/data/'.$projectId.'/versions/'.$id.'/'.$filename;
        $this->downloadFixtures[$url] = $bytes;

        return array_merge([
            'id' => $id,
            'project_id' => $projectId,
            'name' => 'Version '.$id,
            'version_number' => '1.0.'.$id,
            'version_type' => 'release',
            'game_versions' => ['1.21.4'],
            'loaders' => ['paper'],
            'date_published' => '2026-01-01T00:00:00Z',
            'downloads' => 100,
            'files' => [[
                'id' => 'file-'.$id,
                'filename' => $filename,
                'primary' => true,
                'size' => strlen($bytes),
                'url' => $url,
                'hashes' => ['sha1' => hash('sha1', $bytes), 'sha512' => hash('sha512', $bytes)],
            ]],
            'dependencies' => [],
        ], $overrides);
    }

    private function fixtureProject(string $id, string $title, string $type = 'mod', array $loaders = ['paper'], array $overrides = []): array
    {
        return array_merge([
            'id' => $id,
            'slug' => strtolower(trim((string) preg_replace('/[^a-z0-9]+/i', '-', $title), '-')),
            'title' => $title,
            'description' => $title.' description',
            'icon_url' => 'https://cdn.modrinth.com/data/'.$id.'/icon.png',
            'project_type' => $type,
            'loaders' => $loaders,
            'game_versions' => ['1.21.4'],
            'downloads' => 12345,
            'followers' => 67,
            'license' => ['id' => 'MIT', 'name' => 'MIT License'],
            'published' => '2026-01-01T00:00:00Z',
            'updated' => '2026-01-02T00:00:00Z',
            'source_url' => null,
            'issues_url' => null,
            'wiki_url' => null,
            'discord_url' => null,
        ], $overrides);
    }

    // -----------------------------------------------------------------
    // Context detection
    // -----------------------------------------------------------------

    public function test_context_detects_paper_plugins_folder_and_concrete_version(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);

        $this->fakeHttp(function (Request $request) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/tag/game_version')) {
                return Http::response([
                    ['version' => '26.4', 'version_type' => 'release'],
                    ['version' => '26.5-snapshot', 'version_type' => 'snapshot'],
                    ['version' => '1.21.4', 'version_type' => 'release'],
                ]);
            }

            return Http::response(['error' => 'not_found'], 404);
        });

        $res = $this->getJson("/api/game-servers/{$server->id}/modrinth/context")->assertOk()->json('data');

        $this->assertTrue($res['supported']);
        $this->assertSame('paper', $res['loader']);
        $this->assertSame('Paper', $res['loader_label']);
        $this->assertSame('plugin', $res['kind']);
        $this->assertSame('plugins', $res['install_folder']);
        $this->assertSame(['plugin'], $res['project_types']);
        $this->assertFalse($res['modpack']);
        $this->assertSame('1.21.4', $res['game_version']);
        $this->assertSame('variable', $res['game_version_source']);
        $this->assertSame(['paper', 'purpur', 'spigot', 'bukkit', 'folia'], $res['loaders']);
        // Snapshot tags are excluded; the detected version is kept.
        $this->assertSame(['26.4', '1.21.4'], $res['game_versions']);

        $tagRequest = collect($this->modrinthRequests)->first(fn ($r) => str_contains($r['url'], '/tag/game_version'));
        $this->assertNotNull($tagRequest);
        $this->assertStringContainsString('cloud-panel', strtolower($tagRequest['headers']['User-Agent'][0] ?? ''));
    }

    public function test_context_detects_fabric_mods_and_version_from_logs_when_version_is_latest(): void
    {
        $server = $this->makeServer('minecraft-fabric', ['TYPE' => 'FABRIC', 'VERSION' => 'LATEST']);
        $this->agentLogs = "[12:00:00] [main/INFO]: Loading Minecraft 1.21.4 with Fabric Loader 0.16.9\n";

        $this->fakeHttp(function (Request $request) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/tag/game_version')) {
                return Http::response([['version' => '1.21.4', 'version_type' => 'release']]);
            }

            return Http::response([], 404);
        });

        $res = $this->getJson("/api/game-servers/{$server->id}/modrinth/context")->assertOk()->json('data');

        $this->assertTrue($res['supported']);
        $this->assertSame('fabric', $res['loader']);
        $this->assertSame('mod', $res['kind']);
        $this->assertSame('mods', $res['install_folder']);
        $this->assertSame(['mod', 'modpack'], $res['project_types']);
        $this->assertTrue($res['modpack']);
        $this->assertSame(['fabric'], $res['loaders']);
        $this->assertSame('1.21.4', $res['game_version']);
        $this->assertSame('logs', $res['game_version_source']);
        Http::assertSent(fn (Request $request) => str_contains($request->url(), '/v1/containers/cp-game-test/logs'));
    }

    public function test_context_marks_vanilla_unsupported(): void
    {
        $server = $this->makeServer('minecraft-java');
        $this->fakeHttp(fn () => Http::response([], 404));

        $res = $this->getJson("/api/game-servers/{$server->id}/modrinth/context")->assertOk()->json('data');

        $this->assertFalse($res['supported']);
        $this->assertStringContainsString('Vanilla', $res['reason']);
        $this->assertSame([], $res['project_types']);
        $this->assertNull($res['install_folder']);
        $this->assertStringContainsString('VANILLA', (string) $res['type']);

        $search = $this->getJson("/api/game-servers/{$server->id}/modrinth/search")->assertStatus(422);
        $this->assertStringContainsString('Vanilla', (string) $search->json('message'));
        $this->assertCount(0, $this->modrinthRequests);
    }

    // -----------------------------------------------------------------
    // Search + project versions
    // -----------------------------------------------------------------

    public function test_search_builds_modrinth_facets_and_trims_hits(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);

        $this->fakeHttp(function (Request $request) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/search')) {
                return Http::response([
                    'hits' => [[
                        'project_id' => 'hXiIvTyT',
                        'slug' => 'essentialsx',
                        'title' => 'EssentialsX',
                        'description' => 'The essential plugin suite',
                        'author' => 'mdcfe',
                        'icon_url' => 'https://cdn.modrinth.com/icon.png',
                        'downloads' => 999669,
                        'follows' => 861,
                        'display_categories' => ['paper', 'utility', 'economy', 'social', 'management', 'transportation', 'game-mechanics'],
                        'categories' => ['paper'],
                        'project_type' => 'mod',
                        'date_modified' => '2026-05-31T15:05:34Z',
                        'license' => 'GPL-3.0-only',
                        'gallery' => ['https://cdn.modrinth.com/gallery.png'],
                    ]],
                    'offset' => 0,
                    'limit' => 10,
                    'total_hits' => 171,
                ]);
            }

            return Http::response([], 404);
        });

        $res = $this->getJson("/api/game-servers/{$server->id}/modrinth/search?query=ess&limit=10&index=downloads&project_type=plugin")
            ->assertOk()
            ->json('data');

        $this->assertSame(171, $res['total_hits']);
        $this->assertSame(10, $res['limit']);
        $this->assertSame('1.21.4', $res['filters']['game_version']);
        $this->assertSame('plugin', $res['filters']['project_type']);
        $hit = $res['hits'][0];
        $this->assertSame('hXiIvTyT', $hit['project_id']);
        $this->assertSame('EssentialsX', $hit['title']);
        $this->assertSame('plugin', $hit['project_type']);
        $this->assertSame('GPL-3.0-only', $hit['license']);
        $this->assertCount(6, $hit['categories']);
        $this->assertArrayNotHasKey('gallery', $hit);

        $searchRequest = collect($this->modrinthRequests)->first(fn ($r) => str_contains($r['url'], '/search'));
        $this->assertNotNull($searchRequest);
        $query = $this->queryOf($searchRequest['url']);
        $this->assertSame('ess', $query['query']);
        $this->assertSame('downloads', $query['index']);
        $this->assertSame('10', $query['limit']);
        $this->assertSame('0', $query['offset']);
        $this->assertSame([
            ['project_type:plugin'],
            ['categories:paper', 'categories:purpur', 'categories:spigot', 'categories:bukkit', 'categories:folia'],
            ['versions:1.21.4'],
        ], json_decode((string) $query['facets'], true));

        // "any" disables the game-version facet while keeping the loader facets.
        $this->getJson("/api/game-servers/{$server->id}/modrinth/search?project_type=plugin&game_version=any")->assertOk();
        $lastRequest = collect($this->modrinthRequests)->last();
        $lastQuery = $this->queryOf($lastRequest['url']);
        $this->assertSame([
            ['project_type:plugin'],
            ['categories:paper', 'categories:purpur', 'categories:spigot', 'categories:bukkit', 'categories:folia'],
        ], json_decode((string) $lastQuery['facets'], true));

        // Paper servers cannot install mods or modpacks.
        $modpack = $this->getJson("/api/game-servers/{$server->id}/modrinth/search?project_type=modpack")->assertStatus(422);
        $this->assertStringContainsString('supports plugin', (string) $modpack->json('message'));

        // Invalid pagination is rejected by validation.
        $this->getJson("/api/game-servers/{$server->id}/modrinth/search?limit=500")->assertStatus(422)->assertJsonValidationErrors(['limit']);
    }

    public function test_project_detail_filters_versions_and_reports_compatibility(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        $v1 = $this->fixtureVersion('vers0001', 'proj0001', [
            'version_number' => '2.21.0',
            'dependencies' => [['version_id' => null, 'project_id' => 'dep00001', 'dependency_type' => 'required']],
        ], filename: 'EssentialsX-2.21.0.jar');
        $v2 = $this->fixtureVersion('vers0002', 'proj0001', ['version_number' => '2.22.0'], filename: 'EssentialsX-2.22.0.jar');
        // Download URLs must never be delegated to the browser.
        unset($v1['files'][0]['url']);
        $versionQueries = [];

        $this->fakeHttp(function (Request $request) use ($v1, $v2, &$versionQueries) {
            [$path, $query] = $this->mr($request);
            if (str_ends_with($path, '/project/hXiIvTyT/version')) {
                $versionQueries[] = $query;

                return Http::response(isset($query['game_versions']) ? [$v1] : [$v1, $v2]);
            }
            if (str_ends_with($path, '/project/hXiIvTyT')) {
                return Http::response($this->fixtureProject('hXiIvTyT', 'EssentialsX', 'mod', ['bukkit', 'paper', 'spigot']));
            }
            if (str_ends_with($path, '/project/sodium00')) {
                return Http::response($this->fixtureProject('sodium00', 'Sodium', 'mod', ['fabric', 'neoforge', 'quilt']));
            }
            if (str_ends_with($path, '/project/sodium00/version')) {
                return Http::response([]);
            }

            return Http::response(['error' => 'not_found'], 404);
        });

        $res = $this->getJson("/api/game-servers/{$server->id}/modrinth/projects/hXiIvTyT")->assertOk()->json('data');

        $this->assertSame('EssentialsX', $res['project']['title']);
        $this->assertSame('essentialsx', $res['project']['slug']);
        $this->assertSame('plugin', $res['project']['project_type']);
        $this->assertTrue($res['install']['compatible']);
        $this->assertSame('file', $res['install']['mode']);
        $this->assertSame('plugins', $res['install']['folder']);
        $this->assertCount(1, $res['versions']);
        $this->assertSame('vers0001', $res['versions'][0]['id']);
        $this->assertSame('2.21.0', $res['versions'][0]['version_number']);
        $this->assertSame('required', $res['versions'][0]['dependencies'][0]['dependency_type']);
        $this->assertArrayNotHasKey('url', $res['versions'][0]['files'][0]);

        $this->assertSame('["paper","purpur","spigot","bukkit","folia"]', $versionQueries[0]['loaders']);
        $this->assertSame('["1.21.4"]', $versionQueries[0]['game_versions']);
        $this->assertSame('false', $versionQueries[0]['include_changelog']);

        // game_version=any lists every version regardless of Minecraft version.
        $all = $this->getJson("/api/game-servers/{$server->id}/modrinth/projects/hXiIvTyT?game_version=any")->assertOk()->json('data');
        $this->assertCount(2, $all['versions']);
        $this->assertArrayNotHasKey('game_versions', $versionQueries[1]);

        // A Fabric-only mod is not installable on Paper.
        $sodium = $this->getJson("/api/game-servers/{$server->id}/modrinth/projects/sodium00")->assertOk()->json('data');
        $this->assertFalse($sodium['install']['compatible']);
        $this->assertStringContainsString('Paper', (string) $sodium['install']['reason']);
    }

    // -----------------------------------------------------------------
    // Installing plugins / mods
    // -----------------------------------------------------------------

    public function test_install_uploads_plugin_to_plugins_folder_and_resolves_required_dependency(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        $pluginBytes = 'essentials-plugin-bytes';
        $depBytes = 'luckperms-dependency-bytes';
        $primary = $this->fixtureVersion('essvers1', 'essproj1', [
            'version_number' => '2.21.0',
            'name' => '2.21.0 - The Adventure Awakening Update',
            'dependencies' => [
                ['version_id' => null, 'project_id' => 'depproj1', 'dependency_type' => 'required'],
                ['version_id' => null, 'project_id' => 'optproj1', 'dependency_type' => 'optional'],
            ],
        ], bytes: $pluginBytes, filename: 'EssentialsX-2.21.0.jar');
        $dependency = $this->fixtureVersion('depvers1', 'depproj1', [
            'version_number' => '5.4.0',
        ], bytes: $depBytes, filename: 'LuckPerms-5.4.0.jar');
        $depQueries = [];

        $this->fakeHttp(function (Request $request) use ($primary, $dependency, &$depQueries) {
            [$path, $query] = $this->mr($request);
            if (str_ends_with($path, '/version/essvers1')) {
                return Http::response($primary);
            }
            if (str_ends_with($path, '/project/essproj1')) {
                return Http::response($this->fixtureProject('essproj1', 'EssentialsX', 'mod', ['bukkit', 'paper', 'spigot']));
            }
            if (str_ends_with($path, '/project/depproj1/version')) {
                $depQueries[] = $query;

                return Http::response([$dependency]);
            }
            if (str_ends_with($path, '/project/depproj1')) {
                return Http::response($this->fixtureProject('depproj1', 'LuckPerms', 'mod', ['bukkit', 'paper', 'spigot'], ['icon_url' => null]));
            }

            return Http::response(['error' => 'not_found'], 404);
        });

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/install", [
            'version_id' => 'essvers1',
            'game_version' => '1.21.4',
        ])->assertOk();

        $installed = $res->json('data.installed');
        $this->assertCount(2, $installed);

        $this->assertSame('EssentialsX', $installed[0]['project_title']);
        $this->assertSame('2.21.0', $installed[0]['version_number']);
        $this->assertSame('plugins/EssentialsX-2.21.0.jar', $installed[0]['file_path']);
        $this->assertSame('plugins', $installed[0]['folder']);
        $this->assertSame('plugin', $installed[0]['project_type']);
        $this->assertFalse($installed[0]['dependency']);
        $this->assertSame(hash('sha512', $pluginBytes), $installed[0]['sha512']);

        $this->assertSame('LuckPerms', $installed[1]['project_title']);
        $this->assertSame('plugins/LuckPerms-5.4.0.jar', $installed[1]['file_path']);
        $this->assertTrue($installed[1]['dependency']);
        $this->assertSame('plugin', $installed[1]['project_type']);
        $this->assertNull($installed[1]['icon_url']);

        $this->assertStringContainsString('Installed EssentialsX 2.21.0 into plugins/EssentialsX-2.21.0.jar', (string) $res->json('message'));

        // Files were uploaded through the agent volume API with the verified bytes.
        $this->assertSame(
            ['plugins/EssentialsX-2.21.0.jar', 'plugins/LuckPerms-5.4.0.jar'],
            array_column($this->uploads, 'path'),
        );
        $this->assertSame($pluginBytes, $this->uploads[0]['body']);
        $this->assertSame($depBytes, $this->uploads[1]['body']);

        // Dependency resolution used the server's loader + game-version filters.
        $this->assertSame('["paper","purpur","spigot","bukkit","folia"]', $depQueries[0]['loaders']);
        $this->assertSame('["1.21.4"]', $depQueries[0]['game_versions']);

        // Database rows are tracked with hashes and Modrinth metadata.
        $this->assertSame(2, ModrinthInstall::where('game_server_id', $server->id)->count());
        $row = ModrinthInstall::where('file_path', 'plugins/EssentialsX-2.21.0.jar')->firstOrFail();
        $this->assertSame('essproj1', $row->project_id);
        $this->assertSame('essvers1', $row->version_id);
        $this->assertSame('plugin', $row->project_type);
        $this->assertSame(hash('sha1', $pluginBytes), $row->sha1);
        $this->assertSame(hash('sha512', $pluginBytes), $row->sha512);
        $this->assertSame(strlen($pluginBytes), $row->file_size);

        // Re-installing the same version skips the already installed dependency.
        $again = $this->postJson("/api/game-servers/{$server->id}/modrinth/install", ['version_id' => 'essvers1'])->assertOk();
        $this->assertCount(1, $again->json('data.installed'));
        $this->assertCount(3, $this->uploads);
        $this->assertCount(0, $this->deletes);
    }

    public function test_install_aborts_when_download_fails_hash_verification(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        $version = $this->fixtureVersion('essvers1', 'essproj1', filename: 'EssentialsX.jar');
        // Tamper with the CDN response so it no longer matches the SHA-512 in the version metadata.
        $this->downloadFixtures[$version['files'][0]['url']] = 'tampered-bytes';

        $this->fakeHttp(function (Request $request) use ($version) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/version/essvers1')) {
                return Http::response($version);
            }
            if (str_ends_with($path, '/project/essproj1')) {
                return Http::response($this->fixtureProject('essproj1', 'EssentialsX'));
            }

            return Http::response([], 404);
        });

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/install", ['version_id' => 'essvers1'])->assertStatus(422);

        $this->assertStringContainsString('SHA-512', (string) $res->json('message'));
        $this->assertSame([], $this->uploads);
        $this->assertSame(0, ModrinthInstall::count());
    }

    public function test_install_rejects_wrong_loader_versions_and_untrusted_download_hosts(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        $fabricVersion = $this->fixtureVersion('fabvers1', 'fabproj1', ['loaders' => ['fabric']], filename: 'Sodium.jar');
        $untrustedVersion = $this->fixtureVersion('evilvers', 'evilproj1', [], filename: 'Evil.jar');
        $untrustedVersion['files'][0]['url'] = 'https://evil.example/Evil.jar';

        $this->fakeHttp(function (Request $request) use ($fabricVersion, $untrustedVersion) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/version/fabvers1')) {
                return Http::response($fabricVersion);
            }
            if (str_ends_with($path, '/version/evilvers')) {
                return Http::response($untrustedVersion);
            }
            if (str_ends_with($path, '/project/evilproj1')) {
                return Http::response($this->fixtureProject('evilproj1', 'Evil Plugin'));
            }

            return Http::response([], 404);
        });

        $wrongLoader = $this->postJson("/api/game-servers/{$server->id}/modrinth/install", ['version_id' => 'fabvers1'])->assertStatus(422);
        $this->assertStringContainsString('only supports fabric', (string) $wrongLoader->json('message'));

        $untrusted = $this->postJson("/api/game-servers/{$server->id}/modrinth/install", ['version_id' => 'evilvers'])->assertStatus(422);
        $this->assertStringContainsString('allowed Modrinth CDN host', (string) $untrusted->json('message'));

        $this->assertSame([], $this->uploads);
        $this->assertSame([], $this->downloadRequests);
        $this->assertSame(0, ModrinthInstall::count());
    }

    public function test_installing_a_new_version_replaces_the_previous_file(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        ModrinthInstall::create([
            'game_server_id' => $server->id,
            'project_id' => 'essproj1',
            'project_slug' => 'essentialsx',
            'project_title' => 'EssentialsX',
            'project_type' => 'plugin',
            'version_id' => 'oldvers1',
            'version_number' => '2.20.0',
            'file_name' => 'EssentialsX-2.20.0.jar',
            'file_path' => 'plugins/EssentialsX-2.20.0.jar',
            'folder' => 'plugins',
            'sha1' => str_repeat('a', 40),
            'sha512' => str_repeat('b', 128),
            'installed_at' => now(),
        ]);
        $newer = $this->fixtureVersion('newvers1', 'essproj1', ['version_number' => '2.21.0'], filename: 'EssentialsX-2.21.0.jar');

        $this->fakeHttp(function (Request $request) use ($newer) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/version/newvers1')) {
                return Http::response($newer);
            }
            if (str_ends_with($path, '/project/essproj1')) {
                return Http::response($this->fixtureProject('essproj1', 'EssentialsX'));
            }

            return Http::response([], 404);
        });

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/install", ['version_id' => 'newvers1'])->assertOk();

        $this->assertSame(['plugins/EssentialsX-2.20.0.jar'], $this->deletes);
        $this->assertSame(['plugins/EssentialsX-2.21.0.jar'], array_column($this->uploads, 'path'));
        $this->assertSame(['plugins/EssentialsX-2.20.0.jar'], $res->json('data.removed'));

        $rows = ModrinthInstall::where('game_server_id', $server->id)->get();
        $this->assertCount(1, $rows);
        $this->assertSame('plugins/EssentialsX-2.21.0.jar', $rows[0]->file_path);
        $this->assertSame('newvers1', $rows[0]->version_id);
        $this->assertSame('2.21.0', $rows[0]->version_number);
    }

    // -----------------------------------------------------------------
    // Installed list, updates, uninstall
    // -----------------------------------------------------------------

    public function test_installed_lists_folder_files_tracks_updates_and_prunes_stale_rows(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        ModrinthInstall::create([
            'game_server_id' => $server->id,
            'project_id' => 'essproj1',
            'project_slug' => 'essentialsx',
            'project_title' => 'EssentialsX',
            'project_type' => 'plugin',
            'version_id' => 'essvers1',
            'version_number' => '2.21.0',
            'file_name' => 'EssentialsX-2.21.0.jar',
            'file_path' => 'plugins/EssentialsX-2.21.0.jar',
            'folder' => 'plugins',
            'file_size' => 1234,
            'icon_url' => 'https://cdn.modrinth.com/ess.png',
            'installed_at' => now(),
        ]);
        // Tracking row whose file was removed outside the panel (Files tab / SFTP).
        ModrinthInstall::create([
            'game_server_id' => $server->id,
            'project_id' => 'remproj1',
            'project_title' => 'Removed Plugin',
            'project_type' => 'plugin',
            'version_id' => 'remvers1',
            'version_number' => '1.0.0',
            'file_name' => 'Removed.jar',
            'file_path' => 'plugins/Removed.jar',
            'folder' => 'plugins',
            'installed_at' => now(),
        ]);

        $this->agentFiles = [
            ['name' => 'EssentialsX-2.21.0.jar', 'path' => 'plugins/EssentialsX-2.21.0.jar', 'type' => 'file', 'size' => 1234, 'modified_at' => '2026-01-01T00:00:00Z', 'mode' => '0644', 'mime_type' => 'application/java-archive'],
            ['name' => 'manual.jar', 'path' => 'plugins/manual.jar', 'type' => 'file', 'size' => 50, 'modified_at' => null, 'mode' => '0644', 'mime_type' => null],
            ['name' => 'nested', 'path' => 'plugins/nested', 'type' => 'directory', 'size' => 0, 'modified_at' => null, 'mode' => '0755', 'mime_type' => null],
        ];
        $newer = $this->fixtureVersion('essvers2', 'essproj1', ['version_number' => '2.22.0', 'name' => '2.22.0 - Latest', 'version_type' => 'beta']);
        $updateQuery = null;

        $this->fakeHttp(function (Request $request) use ($newer, &$updateQuery) {
            [$path, $query] = $this->mr($request);
            if (str_ends_with($path, '/project/essproj1/version')) {
                $updateQuery = $query;

                return Http::response([$newer]);
            }

            return Http::response([], 404);
        });

        $res = $this->getJson("/api/game-servers/{$server->id}/modrinth/installed?check_updates=1")->assertOk()->json('data');

        $this->assertTrue($res['supported']);
        $this->assertSame('plugins', $res['folder']);
        $this->assertTrue($res['checked_updates']);
        $this->assertCount(2, $res['items']);

        $items = collect($res['items'])->keyBy('path');
        $tracked = $items['plugins/EssentialsX-2.21.0.jar'];
        $this->assertTrue($tracked['tracked']);
        $this->assertSame('EssentialsX', $tracked['project_title']);
        $this->assertSame('2.21.0', $tracked['version_number']);
        $this->assertTrue($tracked['update_available']);
        $this->assertSame('essvers2', $tracked['latest_version']['id']);
        $this->assertSame('2.22.0', $tracked['latest_version']['version_number']);

        $manual = $items['plugins/manual.jar'];
        $this->assertFalse($manual['tracked']);
        $this->assertSame('manual.jar', $manual['name']);
        $this->assertNull($manual['project_title']);
        $this->assertFalse($manual['update_available']);

        $this->assertSame('["paper","purpur","spigot","bukkit","folia"]', $updateQuery['loaders']);
        $this->assertSame('["1.21.4"]', $updateQuery['game_versions']);
        $this->assertFalse(ModrinthInstall::where('file_path', 'plugins/Removed.jar')->exists());
        $this->assertSame(1, ModrinthInstall::where('game_server_id', $server->id)->count());
    }

    public function test_uninstall_removes_file_and_rejects_unsafe_paths(): void
    {
        $server = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        ModrinthInstall::create([
            'game_server_id' => $server->id,
            'project_id' => 'essproj1',
            'project_title' => 'EssentialsX',
            'project_type' => 'plugin',
            'version_id' => 'essvers1',
            'version_number' => '2.21.0',
            'file_name' => 'EssentialsX.jar',
            'file_path' => 'plugins/EssentialsX.jar',
            'folder' => 'plugins',
            'installed_at' => now(),
        ]);
        $this->fakeHttp(fn () => Http::response([], 404));

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/uninstall", ['path' => 'plugins/EssentialsX.jar'])->assertOk();
        $this->assertTrue($res->json('data.removed'));
        $this->assertSame(['plugins/EssentialsX.jar'], $this->deletes);
        $this->assertSame(0, ModrinthInstall::count());

        foreach (['plugins/../server.properties', '/plugins/a.jar', 'server.properties', 'plugins/', 'plugins\\..\\x.jar', 'world/level.dat'] as $badPath) {
            $this->postJson("/api/game-servers/{$server->id}/modrinth/uninstall", ['path' => $badPath])->assertStatus(422);
        }
        $this->assertSame(['plugins/EssentialsX.jar'], $this->deletes);
    }

    // -----------------------------------------------------------------
    // Modpacks
    // -----------------------------------------------------------------

    public function test_modpack_install_endpoint_queues_job_and_validates_compatibility(): void
    {
        Queue::fake();
        $server = $this->makeServer('minecraft-fabric', ['TYPE' => 'FABRIC', 'VERSION' => '1.21.4']);
        $packVersion = $this->fixtureVersion('packvers', 'packproj', [
            'version_number' => '16.0.0',
            'name' => 'Fabulously Optimized 16.0.0',
            'loaders' => ['fabric'],
            'game_versions' => ['1.21.4'],
        ], bytes: 'mrpack-bytes', filename: 'Fabulously.Optimized.mrpack');
        $oldPackVersion = $this->fixtureVersion('oldpvers', 'packproj', [
            'loaders' => ['fabric'],
            'game_versions' => ['1.20.1'],
        ], bytes: 'mrpack-bytes-2', filename: 'Fabulously.Optimized-old.mrpack');

        $this->fakeHttp(function (Request $request) use ($packVersion, $oldPackVersion) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/version/packvers')) {
                return Http::response($packVersion);
            }
            if (str_ends_with($path, '/version/oldpvers')) {
                return Http::response($oldPackVersion);
            }
            if (str_ends_with($path, '/project/packproj')) {
                return Http::response($this->fixtureProject('packproj', 'Fabulously Optimized', 'modpack', ['fabric']));
            }

            return Http::response([], 404);
        });

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/modpacks", ['version_id' => 'packvers'])->assertStatus(202);

        $this->assertSame('queued', $res->json('data.status'));
        $this->assertSame('Fabulously Optimized', $res->json('data.project_title'));
        $this->assertSame('16.0.0', $res->json('data.version_number'));
        $this->assertSame('Fabulously.Optimized.mrpack', $res->json('data.file_name'));
        Queue::assertPushed(InstallModpackJob::class, fn (InstallModpackJob $job) => $job->installId === $res->json('data.id'));
        $this->assertSame(1, GameServerModpackInstall::count());

        $list = $this->getJson("/api/game-servers/{$server->id}/modrinth/modpacks")->assertOk()->json('data');
        $this->assertCount(1, $list);
        $this->assertSame('queued', $list[0]['status']);
        $this->assertSame('fabric', $this->getJson("/api/game-servers/{$server->id}/modrinth/context")->json('data.loader'));

        // Modpack built for another Minecraft version than the server is rejected up front.
        $mismatch = $this->postJson("/api/game-servers/{$server->id}/modrinth/modpacks", ['version_id' => 'oldpvers'])->assertStatus(422);
        $this->assertStringContainsString('configured for Minecraft 1.21.4', (string) $mismatch->json('message'));
        $this->assertSame(1, GameServerModpackInstall::count());

        // Paper servers cannot install modpacks.
        $paper = $this->makeServer('minecraft-paper', ['TYPE' => 'PAPER', 'VERSION' => '1.21.4']);
        $paperRes = $this->postJson("/api/game-servers/{$paper->id}/modrinth/modpacks", ['version_id' => 'packvers'])->assertStatus(422);
        $this->assertStringContainsString('Fabric, Quilt, Forge or NeoForge', (string) $paperRes->json('message'));
    }

    public function test_modpack_job_downloads_server_files_applies_overrides_and_skips_client_files(): void
    {
        // QUEUE_CONNECTION=sync in tests, so dispatching the job runs it inline.
        $server = $this->makeServer('minecraft-fabric', ['TYPE' => 'FABRIC', 'VERSION' => '1.21.4']);
        $apiBytes = 'fabric-api-mod-bytes';
        $apiUrl = 'https://cdn.modrinth.com/data/mod00001/versions/v0000001/fabric-api.jar';
        $clientUrl = 'https://cdn.modrinth.com/data/mod00002/versions/v0000002/client-only.jar';
        $this->downloadFixtures[$apiUrl] = $apiBytes;

        $index = [
            'formatVersion' => 1,
            'game' => 'minecraft',
            'versionId' => '1.0.0',
            'name' => 'Test Pack',
            'files' => [
                [
                    'path' => 'mods/fabric-api.jar',
                    'hashes' => ['sha1' => hash('sha1', $apiBytes), 'sha512' => hash('sha512', $apiBytes)],
                    'env' => ['client' => 'required', 'server' => 'required'],
                    'downloads' => [$apiUrl],
                    'fileSize' => strlen($apiBytes),
                ],
                [
                    'path' => 'mods/client-only.jar',
                    'hashes' => ['sha1' => hash('sha1', 'client'), 'sha512' => hash('sha512', 'client')],
                    'env' => ['client' => 'required', 'server' => 'unsupported'],
                    'downloads' => [$clientUrl],
                    'fileSize' => 6,
                ],
            ],
            'dependencies' => ['minecraft' => '1.21.4', 'fabric-loader' => '0.16.9'],
        ];
        $entries = [
            'overrides/config/app.toml' => 'value = "overrides"',
            'server-overrides/config/app.toml' => 'value = "server-overrides"',
            'server-overrides/server.properties' => "motd=Pack\n",
            'client-overrides/options.txt' => 'client only',
        ];
        $packBytes = $this->buildMrpack($index, $entries);
        $packVersion = $this->fixtureVersion('packvers', 'packproj', [
            'version_number' => '16.0.0',
            'loaders' => ['fabric'],
            'game_versions' => ['1.21.4'],
        ], bytes: $packBytes, filename: 'Fabulously.Optimized.mrpack');

        $this->fakeHttp(function (Request $request) use ($packVersion) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/version/packvers')) {
                return Http::response($packVersion);
            }
            if (str_ends_with($path, '/project/packproj')) {
                return Http::response($this->fixtureProject('packproj', 'Fabulously Optimized', 'modpack', ['fabric']));
            }

            return Http::response([], 404);
        });

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/modpacks", ['version_id' => 'packvers'])->assertStatus(202);
        $record = GameServerModpackInstall::findOrFail($res->json('data.id'));

        $this->assertSame('completed', $record->status);
        $this->assertNull($record->error);
        // 1 mod file + 2 override paths (config/app.toml merged across overrides and server-overrides).
        $this->assertSame(3, $record->total_files);
        $this->assertSame(3, $record->completed_files);
        $this->assertSame('Completed', $record->current_step);
        $this->assertSame(1, $record->summary['files_installed']);
        $this->assertSame(2, $record->summary['overrides_applied']);
        $this->assertSame(1, $record->summary['skipped_client_files']);

        $uploads = [];
        foreach ($this->uploads as $upload) {
            $uploads[$upload['path']] = $upload['body'];
        }
        $this->assertSame($apiBytes, $uploads['mods/fabric-api.jar'] ?? null);
        // server-overrides/ wins over overrides/.
        $this->assertSame('value = "server-overrides"', $uploads['config/app.toml'] ?? null);
        $this->assertSame("motd=Pack\n", $uploads['server.properties'] ?? null);
        $this->assertArrayNotHasKey('mods/client-only.jar', $uploads);
        $this->assertArrayNotHasKey('options.txt', $uploads);
        $this->assertCount(3, $uploads);

        // Client-only files are never downloaded.
        $this->assertNotContains($clientUrl, $this->downloadRequests);
        $this->assertContains($packVersion['files'][0]['url'], $this->downloadRequests);
        $this->assertStringContainsString('Installed mods/fabric-api.jar', (string) $record->log);
        $this->assertStringContainsString('Modpack installation complete', (string) $record->log);
    }

    public function test_modpack_job_rejects_path_traversal_in_index(): void
    {
        $server = $this->makeServer('minecraft-fabric', ['TYPE' => 'FABRIC', 'VERSION' => '1.21.4']);
        $evilUrl = 'https://cdn.modrinth.com/data/mod00009/versions/v0000009/evil.jar';
        $this->downloadFixtures[$evilUrl] = 'evil';
        $index = [
            'formatVersion' => 1,
            'game' => 'minecraft',
            'files' => [[
                'path' => '../evil.jar',
                'hashes' => ['sha1' => hash('sha1', 'evil'), 'sha512' => hash('sha512', 'evil')],
                'env' => ['client' => 'unsupported', 'server' => 'required'],
                'downloads' => [$evilUrl],
                'fileSize' => 4,
            ]],
        ];
        $packBytes = $this->buildMrpack($index, ['overrides/config/ok.toml' => 'ok']);
        $packVersion = $this->fixtureVersion('evilpack', 'evilprj1', [
            'loaders' => ['fabric'],
            'game_versions' => ['1.21.4'],
        ], bytes: $packBytes, filename: 'Evil.mrpack');

        $this->fakeHttp(function (Request $request) use ($packVersion) {
            [$path] = $this->mr($request);
            if (str_ends_with($path, '/version/evilpack')) {
                return Http::response($packVersion);
            }
            if (str_ends_with($path, '/project/evilprj1')) {
                return Http::response($this->fixtureProject('evilprj1', 'Evil Pack', 'modpack', ['fabric']));
            }

            return Http::response([], 404);
        });

        $res = $this->postJson("/api/game-servers/{$server->id}/modrinth/modpacks", ['version_id' => 'evilpack'])->assertStatus(202);
        $record = GameServerModpackInstall::findOrFail($res->json('data.id'));

        $this->assertSame('failed', $record->status);
        $this->assertStringContainsString('unsafe file path', (string) $record->error);
        $this->assertSame([], $this->uploads);
        $this->assertNotContains($evilUrl, $this->downloadRequests);
    }

    /** @param array<string, mixed> $index @param array<string, string> $entries */
    private function buildMrpack(array $index, array $entries): string
    {
        $path = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-mrpack-'.bin2hex(random_bytes(6)).'.mrpack';
        @unlink($path);
        $zip = new ZipArchive;
        $this->assertTrue($zip->open($path, ZipArchive::CREATE) === true);
        $zip->addFromString('modrinth.index.json', (string) json_encode($index));
        foreach ($entries as $name => $content) {
            $zip->addFromString($name, $content);
        }
        $zip->close();
        $bytes = (string) file_get_contents($path);
        @unlink($path);

        return $bytes;
    }
}
