<?php

namespace App\Services\Modrinth;

use App\Exceptions\OperationException;
use App\Jobs\InstallModpackJob;
use App\Models\GameServer;
use App\Models\GameServerModpackInstall;
use App\Models\ModrinthInstall;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use App\Services\GameServerService;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Throwable;
use ZipArchive;

/**
 * Modrinth integration for Minecraft Java game servers.
 *
 * Detects the server software (Paper, Purpur, Spigot, Fabric, Forge, ...) and
 * target Minecraft version, browses the public Modrinth API, downloads the
 * selected plugin/mod/modpack files (verifying SHA-512 hashes) and uploads
 * them directly into the server's persistent volume: plugins/ for plugins,
 * mods/ for mods. Modpacks are extracted and written by a queued job.
 */
class MinecraftModrinthService
{
    /** Keep under the agent raw upload limit (100 MB) and FileService write limit. */
    public const MAX_FILE_BYTES = 104857600;

    public function __construct(
        private readonly ModrinthClient $client,
        private readonly GameServerService $games,
    ) {}

    // ---------------------------------------------------------------------
    // Server profile detection
    // ---------------------------------------------------------------------

    /**
     * @return array<string, array{label: string, kind: 'plugin'|'mod', loaders: string[], modpack: bool}>
     */
    protected function definitions(): array
    {
        return [
            'paper' => ['label' => 'Paper', 'kind' => 'plugin', 'loaders' => ['paper', 'purpur', 'spigot', 'bukkit', 'folia'], 'modpack' => false],
            'purpur' => ['label' => 'Purpur', 'kind' => 'plugin', 'loaders' => ['purpur', 'paper', 'spigot', 'bukkit', 'folia'], 'modpack' => false],
            'spigot' => ['label' => 'Spigot', 'kind' => 'plugin', 'loaders' => ['spigot', 'bukkit', 'paper', 'purpur', 'folia'], 'modpack' => false],
            'bukkit' => ['label' => 'CraftBukkit', 'kind' => 'plugin', 'loaders' => ['bukkit', 'spigot', 'paper', 'purpur', 'folia'], 'modpack' => false],
            'folia' => ['label' => 'Folia', 'kind' => 'plugin', 'loaders' => ['folia', 'paper', 'purpur', 'spigot', 'bukkit'], 'modpack' => false],
            'velocity' => ['label' => 'Velocity', 'kind' => 'plugin', 'loaders' => ['velocity'], 'modpack' => false],
            'waterfall' => ['label' => 'Waterfall', 'kind' => 'plugin', 'loaders' => ['waterfall', 'bungeecord'], 'modpack' => false],
            'bungeecord' => ['label' => 'BungeeCord', 'kind' => 'plugin', 'loaders' => ['bungeecord', 'waterfall'], 'modpack' => false],
            'fabric' => ['label' => 'Fabric', 'kind' => 'mod', 'loaders' => ['fabric'], 'modpack' => true],
            'quilt' => ['label' => 'Quilt', 'kind' => 'mod', 'loaders' => ['quilt', 'fabric'], 'modpack' => true],
            'forge' => ['label' => 'Forge', 'kind' => 'mod', 'loaders' => ['forge'], 'modpack' => true],
            'neoforge' => ['label' => 'NeoForge', 'kind' => 'mod', 'loaders' => ['neoforge'], 'modpack' => true],
        ];
    }

    protected function loaderKeyForType(string $type): ?string
    {
        return match (strtoupper(trim($type))) {
            'PAPER' => 'paper',
            'PURPUR' => 'purpur',
            'SPIGOT' => 'spigot',
            'BUKKIT', 'CRAFTBUKKIT' => 'bukkit',
            'FOLIA' => 'folia',
            'VELOCITY' => 'velocity',
            'WATERFALL' => 'waterfall',
            'BUNGEECORD' => 'bungeecord',
            'FABRIC' => 'fabric',
            'QUILT' => 'quilt',
            'FORGE' => 'forge',
            'NEOFORGE' => 'neoforge',
            default => null,
        };
    }

    /**
     * Detect the Modrinth loader/profile for a game server.
     *
     * @return array<string, mixed>
     */
    public function profile(GameServer $server): array
    {
        $server->loadMissing('template');
        $template = $server->template;
        $vars = $this->games->resolvedVariables($server);
        $game = strtolower((string) ($template?->game ?? ''));
        $slug = strtolower((string) ($template?->slug ?? ''));
        $image = strtolower((string) ($server->image ?? ''));

        $isJava = $game === 'minecraft-java'
            || ($game !== 'minecraft-bedrock' && str_starts_with($image, 'itzg/minecraft-server'));

        $type = strtoupper(trim((string) ($vars['TYPE'] ?? '')));
        if ($type === '') {
            foreach (($template?->variables ?? []) as $variable) {
                if (($variable['key'] ?? null) === 'TYPE') {
                    $type = strtoupper(trim((string) ($variable['default'] ?? '')));
                    break;
                }
            }
        }
        if ($type === '') {
            foreach (['paper', 'purpur', 'spigot', 'fabric', 'neoforge', 'forge', 'velocity', 'waterfall', 'bungeecord', 'bedrock', 'vanilla'] as $candidate) {
                if (str_contains($slug, $candidate)) {
                    $type = strtoupper($candidate);
                    break;
                }
            }
        }

        $base = [
            'minecraft_java' => $isJava,
            'supported' => false,
            'reason' => null,
            'type' => $type !== '' ? $type : null,
            'loader' => null,
            'loader_label' => null,
            'kind' => null,
            'loaders' => [],
            'project_types' => [],
            'default_project_type' => null,
            'install_folder' => null,
            'modpack' => false,
            'game_version' => null,
            'game_version_source' => 'unknown',
            'note' => null,
        ];

        if (! $isJava) {
            return array_merge($base, ['reason' => 'Modrinth plugins, mods and modpacks are only available for Minecraft Java servers.']);
        }

        $key = $this->loaderKeyForType($type);
        $note = null;
        if ($key === null && in_array($type, ['MODRINTH', 'MODRINTH_MODPACK', 'MODPACK'], true)) {
            $loaderKey = $this->loaderKeyForType(strtoupper(trim((string) ($vars['MODRINTH_LOADER'] ?? ''))));
            if ($loaderKey !== null && ($this->definitions()[$loaderKey]['kind'] ?? null) === 'mod') {
                $key = $loaderKey;
                $note = "This server uses itzg's built-in Modrinth loader (TYPE={$type}); files installed here are written to mods/ next to it.";
            }
        }

        if ($key === null) {
            $reason = match (true) {
                in_array($type, ['', 'VANILLA', 'AUTO'], true) => 'This server runs Vanilla, which does not load plugins or mods. Use a Paper or Purpur template for plugins, or Fabric, Forge or NeoForge for mods, then install from Modrinth here. The server type (TYPE) is read from Startup & settings.',
                str_starts_with($type, 'MODRINTH') => "This server uses itzg's built-in Modrinth integration (TYPE={$type}). Set MODRINTH_LOADER to fabric, quilt, forge or neoforge, or switch to a Fabric/Forge/NeoForge template, to manage mods from this tab.",
                default => 'Server type '.($type ?: 'unknown').' is not supported by the Modrinth installer. Supported types: Paper, Purpur, Spigot, Bukkit, Folia, Velocity, Waterfall, BungeeCord, Fabric, Quilt, Forge and NeoForge.',
            };
            $rawVersion = $this->parseConcreteVersion(trim((string) ($vars['VERSION'] ?? '')))
                ?? $this->parseConcreteVersion(trim((string) ($server->version ?? '')));

            return array_merge($base, [
                'game_version' => $rawVersion,
                'game_version_source' => $rawVersion !== null ? 'variable' : 'unknown',
                'reason' => $reason,
            ]);
        }

        $def = $this->definitions()[$key];
        $version = $this->resolveGameVersion($server, $vars);
        $kind = $def['kind'];
        $projectTypes = $kind === 'mod' && $def['modpack'] ? ['mod', 'modpack'] : [$kind];

        return array_merge($base, [
            'supported' => true,
            'loader' => $key,
            'loader_label' => $def['label'],
            'kind' => $kind,
            'loaders' => $def['loaders'],
            'project_types' => $projectTypes,
            'default_project_type' => $kind,
            'install_folder' => $kind === 'plugin' ? 'plugins' : 'mods',
            'modpack' => (bool) $def['modpack'],
            'game_version' => $version['version'],
            'game_version_source' => $version['source'],
            'note' => $note,
        ]);
    }

    /**
     * Context + filter options for the dashboard's Plugins & Mods tab.
     *
     * @return array<string, mixed>
     */
    public function context(GameServer $server): array
    {
        $profile = $this->profile($server);
        $versions = $profile['supported'] ? $this->popularGameVersions() : [];
        if ($profile['game_version'] !== null && ! in_array($profile['game_version'], $versions, true)) {
            array_unshift($versions, $profile['game_version']);
        }

        return array_merge($profile, [
            'game_versions' => array_values(array_unique($versions)),
            'folders' => $profile['supported'] ? [$profile['install_folder']] : [],
            'api' => 'Modrinth API v2 (api.modrinth.com/v2)',
        ]);
    }

    /**
     * @return array<string, mixed>
     */
    protected function requireProfile(GameServer $server): array
    {
        $profile = $this->profile($server);
        if (! $profile['supported']) {
            throw new OperationException($profile['reason'] ?? 'Modrinth installation is not available for this server.');
        }

        return $profile;
    }

    protected function parseConcreteVersion(string $raw): ?string
    {
        $raw = trim($raw);
        if ($raw === '') {
            return null;
        }
        if (in_array(strtoupper($raw), ['LATEST', 'SNAPSHOT', 'UNKNOWN', 'AUTO'], true)) {
            return null;
        }
        // 1.21.4, 26.4, 1.20.1, optionally followed by a release candidate / pre-release suffix
        if (preg_match('/^(\d+\.\d+(?:\.\d+)?)((?:-(?:rc|pre)-\d+)?)$/i', $raw, $m)) {
            return $m[1].$m[2];
        }
        // Forge style values such as 1.20.1-47.2.0 -> Minecraft 1.20.1
        if (preg_match('/^(\d+\.\d+(?:\.\d+)?)[-+ _]/', $raw, $m)) {
            return $m[1];
        }

        return null;
    }

    /**
     * @param  array<string, string>  $vars
     * @return array{version: ?string, source: string}
     */
    protected function resolveGameVersion(GameServer $server, array $vars): array
    {
        // The VERSION environment variable is what itzg/minecraft-server actually
        // boots. When it is a concrete version we trust it; for LATEST the boot
        // logs tell us what was really installed, and the server "version"
        // metadata field is the last fallback.
        $fromVariable = $this->parseConcreteVersion(trim((string) ($vars['VERSION'] ?? '')));
        if ($fromVariable !== null) {
            return ['version' => $fromVariable, 'source' => 'variable'];
        }
        $detected = $this->detectVersionFromLogs($server);
        if ($detected !== null) {
            return ['version' => $detected, 'source' => 'logs'];
        }
        $fromMeta = $this->parseConcreteVersion(trim((string) ($server->version ?? '')));
        if ($fromMeta !== null) {
            return ['version' => $fromMeta, 'source' => 'variable'];
        }

        return ['version' => null, 'source' => 'unknown'];
    }

    /**
     * When VERSION=LATEST, read the real Minecraft version from the container's
     * boot logs (Paper/Vanilla/Fabric/Forge/NeoForge all print it). Cached so
     * opening the Modrinth tab does not stream logs on every request.
     */
    protected function detectVersionFromLogs(GameServer $server): ?string
    {
        $server->loadMissing('node');
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            return null;
        }
        $cacheKey = 'modrinth:mc-version:'.$server->id;
        $cached = Cache::get($cacheKey);
        if (is_string($cached)) {
            return $cached !== '' ? $cached : null;
        }

        $version = '';
        try {
            $logs = AgentClient::for($node)->logs($this->games->containerNameFor($server), 1000, false, 15);
            $patterns = [
                '/Starting minecraft server version\s+(\d+\.\d+(?:\.\d+)?)/i',
                '/Loading Minecraft\s+(\d+\.\d+(?:\.\d+)?)\s+with Fabric Loader/i',
                '/(?:NeoForge|Forge) mod loading, version [^,\r\n]+,\s*for MC\s+(\d+\.\d+(?:\.\d+)?)/i',
                '/\(MC:\s*(\d+\.\d+(?:\.\d+)?)\)/i',
                '/Minecraft Version[:\s]+(\d+\.\d+(?:\.\d+)?)/i',
            ];
            foreach ($patterns as $pattern) {
                if (preg_match_all($pattern, $logs, $matches) && ! empty($matches[1])) {
                    $candidate = $this->parseConcreteVersion((string) end($matches[1]));
                    if ($candidate !== null) {
                        $version = $candidate;
                        break;
                    }
                }
            }
        } catch (Throwable) {
            $version = '';
        }
        Cache::put($cacheKey, $version, $version !== '' ? 300 : 60);

        return $version !== '' ? $version : null;
    }

    /**
     * Recent Minecraft release versions from the Modrinth tag endpoint.
     *
     * @return string[]
     */
    public function popularGameVersions(): array
    {
        try {
            $versions = Cache::remember('modrinth:game-versions:releases', 43200, function () {
                $out = [];
                foreach ($this->client->tags('game_version') as $tag) {
                    if (! is_array($tag)) {
                        continue;
                    }
                    if (($tag['version_type'] ?? null) === 'release' && ! empty($tag['version'])) {
                        $out[] = (string) $tag['version'];
                        if (count($out) >= 40) {
                            break;
                        }
                    }
                }

                return $out;
            });

            return is_array($versions) ? array_values($versions) : [];
        } catch (Throwable) {
            return [];
        }
    }

    // ---------------------------------------------------------------------
    // Browsing (Modrinth search + project versions)
    // ---------------------------------------------------------------------

    /**
     * @param  array<string, mixed>  $params
     * @return array<string, mixed>
     */
    public function search(GameServer $server, array $params): array
    {
        $profile = $this->requireProfile($server);
        $projectType = (string) ($params['project_type'] ?? $profile['default_project_type']);
        if (! in_array($projectType, $profile['project_types'], true)) {
            throw new OperationException("This server ({$profile['loader_label']}) supports ".implode(' and ', $profile['project_types'])." from Modrinth, not {$projectType}.");
        }
        $version = $this->requestedGameVersion($profile, $params);
        $query = trim((string) ($params['query'] ?? ''));
        $index = (string) ($params['index'] ?? 'relevance');
        if (! in_array($index, ['relevance', 'downloads', 'follows', 'newest', 'updated'], true)) {
            $index = 'relevance';
        }
        $limit = max(1, min(50, (int) ($params['limit'] ?? 20)));
        $offset = max(0, min(100000, (int) ($params['offset'] ?? 0)));
        $facets = $this->facets($projectType, $profile['loaders'], $version);

        $raw = $this->client->search($query, (string) json_encode($facets, JSON_UNESCAPED_SLASHES), $index, $offset, $limit);
        $hits = [];
        foreach ((array) ($raw['hits'] ?? []) as $hit) {
            if (! is_array($hit)) {
                continue;
            }
            $hits[] = [
                'project_id' => (string) ($hit['project_id'] ?? ''),
                'slug' => isset($hit['slug']) ? (string) $hit['slug'] : null,
                'title' => (string) ($hit['title'] ?? 'Untitled'),
                'description' => (string) ($hit['description'] ?? ''),
                'author' => (string) ($hit['author'] ?? ''),
                'icon_url' => isset($hit['icon_url']) && is_string($hit['icon_url']) ? $hit['icon_url'] : null,
                'downloads' => (int) ($hit['downloads'] ?? 0),
                'follows' => (int) ($hit['follows'] ?? 0),
                'categories' => array_values(array_slice((array) ($hit['display_categories'] ?? $hit['categories'] ?? []), 0, 6)),
                'project_type' => $projectType,
                'date_modified' => $hit['date_modified'] ?? null,
                'license' => isset($hit['license']) && is_scalar($hit['license']) ? (string) $hit['license'] : null,
            ];
        }

        return [
            'hits' => $hits,
            'total_hits' => (int) ($raw['total_hits'] ?? count($hits)),
            'offset' => $offset,
            'limit' => $limit,
            'filters' => [
                'query' => $query,
                'project_type' => $projectType,
                'loader' => $profile['loader'],
                'loaders' => $profile['loaders'],
                'game_version' => $version,
                'index' => $index,
            ],
        ];
    }

    /**
     * @param  string[]  $loaders
     * @return array<int, array<int, string>>
     */
    protected function facets(string $projectType, array $loaders, ?string $version): array
    {
        $facets = [['project_type:'.$projectType]];
        if ($loaders !== []) {
            $facets[] = array_map(fn (string $loader) => 'categories:'.$loader, $loaders);
        }
        if ($version !== null && $version !== '') {
            $facets[] = ['versions:'.$version];
        }

        return $facets;
    }

    /**
     * Resolve the game version filter for a request. "any" disables the version
     * filter; an omitted parameter uses the server's detected version.
     *
     * @param  array<string, mixed>  $profile
     * @param  array<string, mixed>  $params
     */
    public function requestedGameVersion(array $profile, array $params): ?string
    {
        if (array_key_exists('game_version', $params)) {
            $raw = $params['game_version'];
            if ($raw === 'any') {
                return null;
            }
            if (is_string($raw) && $raw !== '') {
                return $raw;
            }
        }

        return $profile['game_version'];
    }

    /**
     * Project detail + compatible versions for the install dialog.
     *
     * @param  array<string, mixed>  $params
     * @return array<string, mixed>
     */
    public function projectDetail(GameServer $server, string $idOrSlug, array $params): array
    {
        $profile = $this->requireProfile($server);
        $version = $this->requestedGameVersion($profile, $params);
        $project = $this->client->project($idOrSlug);
        $projectId = (string) ($project['id'] ?? '');
        if ($projectId === '') {
            throw new ModrinthException('Modrinth returned an invalid project.');
        }

        $isModpack = ($project['project_type'] ?? '') === 'modpack';
        $displayType = $isModpack ? 'modpack' : $profile['default_project_type'];
        $rawVersions = $this->client->projectVersions($projectId, $profile['loaders'], $version ? [$version] : [], false);
        $versions = [];
        foreach ($rawVersions as $rawVersion) {
            if (is_array($rawVersion)) {
                $versions[] = $this->trimVersion($rawVersion);
            }
        }

        $projectLoaders = array_values(array_intersect(
            $profile['loaders'],
            array_map('strtolower', array_filter((array) ($project['loaders'] ?? []), 'is_string')),
        ));
        $allowedType = $isModpack
            ? (bool) $profile['modpack']
            : in_array($profile['default_project_type'], $profile['project_types'], true);
        $compatible = $allowedType && $projectLoaders !== [];
        $reason = null;
        if (! $allowedType) {
            $reason = $isModpack
                ? "Modpacks can only be installed on Fabric, Quilt, Forge or NeoForge servers. This server runs {$profile['loader_label']}."
                : "This project cannot be installed on {$profile['loader_label']}.";
        } elseif ($projectLoaders === []) {
            $projectLoaderNames = array_slice(array_values(array_filter((array) ($project['loaders'] ?? []), 'is_string')), 0, 8);
            $reason = 'This project does not support '.$profile['loader_label']
                .($projectLoaderNames !== [] ? ' (supported loaders: '.implode(', ', $projectLoaderNames).').' : '.');
        }

        $license = $project['license'] ?? null;

        return [
            'project' => [
                'id' => $projectId,
                'slug' => isset($project['slug']) ? (string) $project['slug'] : null,
                'title' => (string) ($project['title'] ?? 'Untitled'),
                'description' => (string) ($project['description'] ?? ''),
                'icon_url' => isset($project['icon_url']) && is_string($project['icon_url']) ? $project['icon_url'] : null,
                'project_type' => $displayType,
                'loaders' => array_values(array_filter((array) ($project['loaders'] ?? []), 'is_string')),
                'game_versions' => array_values(array_filter((array) ($project['game_versions'] ?? []), 'is_string')),
                'downloads' => (int) ($project['downloads'] ?? 0),
                'followers' => (int) ($project['followers'] ?? 0),
                'license' => is_array($license) ? ($license['name'] ?? $license['id'] ?? null) : null,
                'published' => $project['published'] ?? null,
                'updated' => $project['updated'] ?? null,
                'source_url' => isset($project['source_url']) && is_string($project['source_url']) ? $project['source_url'] : null,
                'issues_url' => isset($project['issues_url']) && is_string($project['issues_url']) ? $project['issues_url'] : null,
                'wiki_url' => isset($project['wiki_url']) && is_string($project['wiki_url']) ? $project['wiki_url'] : null,
                'discord_url' => isset($project['discord_url']) && is_string($project['discord_url']) ? $project['discord_url'] : null,
            ],
            'versions' => $versions,
            'filters' => [
                'loader' => $profile['loader'],
                'loaders' => $profile['loaders'],
                'game_version' => $version,
                'project_type' => $displayType,
            ],
            'install' => [
                'mode' => $isModpack ? 'modpack' : 'file',
                'folder' => $isModpack ? null : $profile['install_folder'],
                'allowed' => $allowedType,
                'compatible' => $compatible,
                'reason' => $reason,
            ],
        ];
    }

    /**
     * @param  array<string, mixed>  $version
     * @return array<string, mixed>
     */
    protected function trimVersion(array $version): array
    {
        $files = [];
        foreach ((array) ($version['files'] ?? []) as $file) {
            if (! is_array($file)) {
                continue;
            }
            $hashes = is_array($file['hashes'] ?? null) ? $file['hashes'] : [];
            $files[] = [
                'id' => isset($file['id']) && is_scalar($file['id']) ? (string) $file['id'] : null,
                'filename' => (string) ($file['filename'] ?? 'file'),
                'primary' => (bool) ($file['primary'] ?? false),
                'size' => (int) ($file['size'] ?? 0),
                'hashes' => [
                    'sha1' => isset($hashes['sha1']) ? (string) $hashes['sha1'] : null,
                    'sha512' => isset($hashes['sha512']) ? (string) $hashes['sha512'] : null,
                ],
            ];
        }
        $dependencies = [];
        foreach ((array) ($version['dependencies'] ?? []) as $dep) {
            if (! is_array($dep)) {
                continue;
            }
            $dependencies[] = [
                'version_id' => isset($dep['version_id']) && is_scalar($dep['version_id']) ? (string) $dep['version_id'] : null,
                'project_id' => isset($dep['project_id']) && is_scalar($dep['project_id']) ? (string) $dep['project_id'] : null,
                'dependency_type' => (string) ($dep['dependency_type'] ?? 'required'),
            ];
        }

        return [
            'id' => (string) ($version['id'] ?? ''),
            'name' => (string) ($version['name'] ?? $version['version_number'] ?? ''),
            'version_number' => (string) ($version['version_number'] ?? $version['name'] ?? $version['id'] ?? ''),
            'version_type' => (string) ($version['version_type'] ?? 'release'),
            'game_versions' => array_values(array_filter((array) ($version['game_versions'] ?? []), 'is_string')),
            'loaders' => array_values(array_filter((array) ($version['loaders'] ?? []), 'is_string')),
            'date_published' => $version['date_published'] ?? null,
            'downloads' => (int) ($version['downloads'] ?? 0),
            'files' => $files,
            'dependencies' => $dependencies,
        ];
    }

    // ---------------------------------------------------------------------
    // Single plugin / mod installation
    // ---------------------------------------------------------------------

    /**
     * Install a plugin or mod version (optionally resolving required Modrinth
     * dependencies) and upload the verified file(s) into plugins/ or mods/.
     *
     * @param  array<string, mixed>  $data
     * @return array<string, mixed>
     */
    public function install(GameServer $server, array $data): array
    {
        $profile = $this->requireProfile($server);
        $server->loadMissing('node');
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The game server node is not available.');
        }

        $versionFilter = $this->requestedGameVersion($profile, $data);
        $versionId = isset($data['version_id']) && is_string($data['version_id']) && $data['version_id'] !== '' ? $data['version_id'] : null;
        $projectId = isset($data['project_id']) && is_string($data['project_id']) && $data['project_id'] !== '' ? $data['project_id'] : null;
        if ($versionId === null && $projectId === null) {
            throw new OperationException('Provide a Modrinth version or project to install.');
        }
        $includeDependencies = (bool) ($data['include_dependencies'] ?? true);

        $state = ['installed' => [], 'warnings' => [], 'removed' => [], 'visited' => []];
        $this->installResolved($server, $profile, $state, $projectId, $versionId, $versionFilter, false, 0, $includeDependencies);

        if ($state['installed'] === []) {
            throw new OperationException('Nothing was installed.');
        }
        $primary = $state['installed'][0];
        $dependencyCount = count($state['installed']) - 1;
        $message = "Installed {$primary['project_title']} {$primary['version_number']} into {$primary['file_path']}. Restart the server to load it.";
        if ($dependencyCount > 0) {
            $message .= ' Also installed '.$dependencyCount.' required '.($dependencyCount === 1 ? 'dependency' : 'dependencies').'.';
        }
        $warnings = array_values(array_unique($state['warnings']));

        return [
            'installed' => $state['installed'],
            'warnings' => $warnings,
            'removed' => $state['removed'],
            'restart_required' => true,
            'folder' => $profile['install_folder'],
            'message' => $message,
        ];
    }

    /**
     * Recursively install one Modrinth project/version into the profile folder.
     *
     * @param  array<string, mixed>  $profile
     * @param  array<string, mixed>  $state
     *
     * @throws OperationException
     */
    protected function installResolved(
        GameServer $server,
        array $profile,
        array &$state,
        ?string $projectId,
        ?string $versionId,
        ?string $versionFilter,
        bool $isDependency,
        int $depth,
        bool $includeDependencies,
    ): void {
        if ($depth > 8) {
            throw new OperationException('Dependency resolution stopped: the dependency chain is too deep.');
        }

        // 1. Resolve the Modrinth version.
        if ($versionId !== null) {
            $version = $this->client->version($versionId);
        } else {
            if ($projectId === null) {
                throw new OperationException('A Modrinth project is required.');
            }
            $versions = $this->client->projectVersions($projectId, $profile['loaders'], $versionFilter ? [$versionFilter] : [], false);
            $version = null;
            foreach ($versions as $candidate) {
                if (is_array($candidate)) {
                    $version = $candidate;
                    break;
                }
            }
            if ($version === null) {
                throw new OperationException('No compatible version was found for '.$profile['loader_label'].($versionFilter ? " {$versionFilter}" : '').'.');
            }
        }

        $resolvedProjectId = (string) ($version['project_id'] ?? '');
        if ($resolvedProjectId === '') {
            throw new OperationException('Modrinth returned an invalid version.');
        }
        if ($projectId !== null && $resolvedProjectId !== $projectId) {
            throw new OperationException('The selected version does not belong to the requested Modrinth project.');
        }
        $resolvedVersionId = (string) ($version['id'] ?? '');
        if ($resolvedVersionId === '') {
            throw new OperationException('Modrinth returned an invalid version.');
        }

        if (isset($state['visited'][$resolvedProjectId])) {
            return;
        }
        $state['visited'][$resolvedProjectId] = true;

        // 2. Skip dependencies that are already installed at this exact version.
        $existing = ModrinthInstall::where('game_server_id', $server->id)
            ->where('project_id', $resolvedProjectId)
            ->first();
        if ($isDependency && $existing && (string) $existing->version_id === $resolvedVersionId && $existing->folder === $profile['install_folder']) {
            return;
        }

        // 3. Verify the version actually supports this server software.
        $versionLoaders = array_map('strtolower', array_filter((array) ($version['loaders'] ?? []), 'is_string'));
        if (array_intersect($versionLoaders, $profile['loaders']) === []) {
            $names = $versionLoaders !== [] ? implode(', ', $versionLoaders) : 'unknown';
            throw new OperationException("This version only supports {$names} and cannot be installed on a {$profile['loader_label']} server.");
        }

        $project = $this->client->project($resolvedProjectId);
        $title = (string) ($project['title'] ?? $project['slug'] ?? $resolvedProjectId);
        if (($project['project_type'] ?? '') === 'modpack') {
            throw new OperationException("{$title} is a modpack. Install it from the Modpacks tab so all files and overrides are applied.");
        }

        // 4. Pick and validate the primary file.
        $file = $this->selectPrimaryFile($version);
        if ($file === null) {
            throw new OperationException("Modrinth version {$resolvedVersionId} of {$title} has no downloadable file.");
        }
        $rawFileName = (string) ($file['filename'] ?? '');
        $extension = strtolower(pathinfo($rawFileName, PATHINFO_EXTENSION));
        if (! in_array($extension, ['jar', 'zip'], true)) {
            throw new OperationException('Unsupported file type'.($extension !== '' ? " (.{$extension})" : '')." for {$title}. Only .jar and .zip files can be installed as plugins or mods.");
        }
        $this->assertFileSize($file, $title);
        $url = $this->versionFileUrl($file);
        $hashes = is_array($file['hashes'] ?? null) ? $file['hashes'] : [];
        if (! self::hasUsableHash($hashes)) {
            throw new OperationException("The Modrinth file for {$title} has no checksum hash, so it cannot be verified safely.");
        }

        // 5. Download (verifying hashes) and upload to the server volume.
        $fileName = $this->safeFileName($rawFileName, $project, $version);
        $folder = $profile['install_folder'];
        $targetPath = $folder.'/'.$fileName;
        $versionNumber = (string) ($version['version_number'] ?? $version['name'] ?? $resolvedVersionId);
        $versionName = isset($version['name']) && is_string($version['name']) ? $version['name'] : null;

        $agent = AgentClient::for($server->node);
        $volume = $this->games->volumeNameFor($server);
        $tmp = $this->tempPath('file');
        try {
            $downloaded = $this->client->download(
                $url,
                $tmp,
                isset($hashes['sha512']) ? (string) $hashes['sha512'] : null,
                isset($hashes['sha1']) ? (string) $hashes['sha1'] : null,
                self::MAX_FILE_BYTES,
            );
            $agent->uploadFile('PUT', '/v1/volumes/'.rawurlencode($volume).'/files', ['path' => $targetPath], $tmp, 300);
        } finally {
            @unlink($tmp);
        }

        // 6. Remove the previous file of this project when updating/reinstalling,
        //    and any tracking row whose path we just overwrote.
        $previousInstalls = ModrinthInstall::where('game_server_id', $server->id)
            ->where('project_id', $resolvedProjectId)
            ->get();
        foreach ($previousInstalls as $old) {
            if ($old->file_path === $targetPath) {
                continue;
            }
            if ($this->isRemovableModrinthPath($old->file_path)) {
                try {
                    $agent->request('POST', '/v1/volumes/'.rawurlencode($volume).'/files/delete', json: ['path' => $old->file_path]);
                    $state['removed'][] = $old->file_path;
                } catch (Throwable $e) {
                    $state['warnings'][] = "Could not remove the previous file {$old->file_path}: ".$e->getMessage();
                }
            }
            $old->delete();
        }
        ModrinthInstall::where('game_server_id', $server->id)
            ->where('file_path', $targetPath)
            ->where('project_id', '!=', $resolvedProjectId)
            ->delete();

        /** @var ModrinthInstall $install */
        $install = ModrinthInstall::updateOrCreate(
            ['game_server_id' => $server->id, 'file_path' => $targetPath],
            [
                'project_id' => $resolvedProjectId,
                'project_slug' => isset($project['slug']) && is_string($project['slug']) ? $project['slug'] : null,
                'project_title' => $title,
                'project_type' => $profile['kind'],
                'version_id' => $resolvedVersionId,
                'version_number' => Str::limit($versionNumber, 70, ''),
                'version_name' => $versionName !== null ? Str::limit($versionName, 240, '') : null,
                'file_name' => $fileName,
                'file_path' => $targetPath,
                'folder' => $folder,
                'file_size' => $downloaded['size'],
                'sha1' => $downloaded['sha1'],
                'sha512' => $downloaded['sha512'],
                'icon_url' => isset($project['icon_url']) && is_string($project['icon_url']) ? $project['icon_url'] : null,
                'installed_at' => now(),
            ],
        );

        $state['installed'][] = [
            'id' => $install->id,
            'project_id' => $resolvedProjectId,
            'project_slug' => $install->project_slug,
            'project_title' => $title,
            'project_type' => $profile['kind'],
            'version_id' => $resolvedVersionId,
            'version_number' => $versionNumber,
            'version_name' => $versionName,
            'file_name' => $fileName,
            'file_path' => $targetPath,
            'folder' => $folder,
            'size' => $downloaded['size'],
            'sha1' => $downloaded['sha1'],
            'sha512' => $downloaded['sha512'],
            'icon_url' => $install->icon_url,
            'dependency' => $isDependency,
        ];

        ActivityLogger::log(
            'game.modrinth_installed',
            ($isDependency ? 'Installed dependency ' : 'Installed ')."{$title} {$versionNumber} into {$targetPath} on {$server->name}",
            $server,
            ['project_id' => $resolvedProjectId, 'version_id' => $resolvedVersionId, 'path' => $targetPath, 'dependency' => $isDependency],
        );

        // 7. Resolve required dependencies (recursively).
        if (! $includeDependencies) {
            return;
        }
        $dependencies = is_array($version['dependencies'] ?? null) ? $version['dependencies'] : [];
        foreach ($dependencies as $dependency) {
            if (! is_array($dependency)) {
                continue;
            }
            $dependencyType = (string) ($dependency['dependency_type'] ?? '');
            $dependencyProjectId = isset($dependency['project_id']) && is_string($dependency['project_id']) && $dependency['project_id'] !== '' ? $dependency['project_id'] : null;
            $dependencyVersionId = isset($dependency['version_id']) && is_string($dependency['version_id']) && $dependency['version_id'] !== '' ? $dependency['version_id'] : null;

            if ($dependencyType === 'incompatible') {
                if ($dependencyProjectId !== null) {
                    $installedConflict = ModrinthInstall::where('game_server_id', $server->id)->where('project_id', $dependencyProjectId)->first();
                    if ($installedConflict) {
                        $state['warnings'][] = "{$title} is marked incompatible with already installed {$installedConflict->project_title}.";
                    }
                }

                continue;
            }
            if ($dependencyType !== 'required' || $dependencyProjectId === null) {
                continue;
            }
            if (isset($state['visited'][$dependencyProjectId])) {
                continue;
            }
            if (count($state['installed']) >= 25) {
                $state['warnings'][] = 'Stopped installing required dependencies after 25 installations to avoid a runaway install.';
                break;
            }
            try {
                $this->installResolved($server, $profile, $state, $dependencyProjectId, $dependencyVersionId, $versionFilter, true, $depth + 1, true);
            } catch (Throwable $e) {
                $state['warnings'][] = "Required dependency {$dependencyProjectId} could not be installed: ".$e->getMessage();
            }
        }
    }

    /** @param array<string, mixed> $version @return array<string, mixed>|null */
    protected function selectPrimaryFile(array $version): ?array
    {
        $files = array_values(array_filter((array) ($version['files'] ?? []), 'is_array'));
        foreach ($files as $file) {
            if (($file['primary'] ?? false) === true) {
                return $file;
            }
        }

        return $files[0] ?? null;
    }

    /** @param array<string, mixed> $file */
    protected function assertFileSize(array $file, string $title): void
    {
        $size = isset($file['size']) ? (int) $file['size'] : 0;
        if ($size > self::MAX_FILE_BYTES) {
            throw new OperationException("The file for {$title} is ".number_format($size / 1048576, 1).' MB, which exceeds the 100 MB upload limit supported by the panel file service. Install it manually through SFTP or the Files tab.');
        }
    }

    /** @param array<string, mixed> $file */
    protected function versionFileUrl(array $file): string
    {
        $candidates = [];
        if (isset($file['url']) && is_string($file['url'])) {
            $candidates[] = $file['url'];
        }
        if (isset($file['downloads']) && is_array($file['downloads'])) {
            foreach ($file['downloads'] as $candidate) {
                if (is_string($candidate)) {
                    $candidates[] = $candidate;
                }
            }
        }
        foreach ($candidates as $candidate) {
            if ($this->client->isAllowedDownloadUrl($candidate)) {
                return $candidate;
            }
        }

        throw new OperationException('The file does not provide a download URL on an allowed Modrinth CDN host.');
    }

    /**
     * Sanitize a Modrinth file name for use inside the volume.
     *
     * @param  array<string, mixed>  $project
     * @param  array<string, mixed>  $version
     */
    protected function safeFileName(string $rawFileName, array $project, array $version): string
    {
        $filename = basename(str_replace('\\', '/', $rawFileName));
        $extension = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
        $filename = preg_replace('/[^A-Za-z0-9._+()\[\] -]/', '_', $filename) ?? '';
        $filename = ltrim($filename, '.');
        if ($filename === '' || $filename === '.' || $filename === '..') {
            $slug = (string) preg_replace('/[^A-Za-z0-9._-]/', '-', (string) ($project['slug'] ?? $project['id'] ?? 'project'));
            $versionNumber = (string) preg_replace('/[^A-Za-z0-9._-]/', '-', (string) ($version['version_number'] ?? $version['id'] ?? 'version'));
            $safeExt = in_array($extension, ['jar', 'zip'], true) ? $extension : 'jar';
            $filename = ($slug !== '' ? $slug : 'project').'-'.($versionNumber !== '' ? $versionNumber : 'version').'.'.$safeExt;
        }
        if (strlen($filename) > 180) {
            $ext = pathinfo($filename, PATHINFO_EXTENSION);
            $base = substr(pathinfo($filename, PATHINFO_FILENAME), 0, 150);
            $filename = $base.($ext !== '' ? '.'.$ext : '');
        }

        return $filename;
    }

    // ---------------------------------------------------------------------
    // Installed files, update checks and uninstall
    // ---------------------------------------------------------------------

    /**
     * List files currently present in plugins/ or mods/, enriched with the
     * tracked Modrinth project/version metadata. Optionally checks for updates.
     *
     * @return array<string, mixed>
     */
    public function installed(GameServer $server, bool $checkUpdates = false): array
    {
        $profile = $this->profile($server);
        if (! $profile['supported']) {
            return [
                'supported' => false,
                'reason' => $profile['reason'],
                'folder' => null,
                'items' => [],
                'checked_updates' => false,
            ];
        }
        $server->loadMissing('node');
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The game server node is not available.');
        }

        $folder = $profile['install_folder'];
        $agent = AgentClient::for($node);
        $volume = $this->games->volumeNameFor($server);

        try {
            $entries = $agent->request('GET', '/v1/volumes/'.rawurlencode($volume).'/files', ['path' => $folder]);
        } catch (AgentException $e) {
            if ($e->status === 404) {
                $entries = [];
            } else {
                throw $e;
            }
        }
        $files = [];
        foreach ((array) $entries as $entry) {
            if (! is_array($entry) || ($entry['type'] ?? null) !== 'file') {
                continue;
            }
            $path = (string) ($entry['path'] ?? '');
            if ($path === '' || ! str_starts_with($path, $folder.'/')) {
                $name = (string) ($entry['name'] ?? '');
                if ($name === '' || str_contains($name, '/')) {
                    continue;
                }
                $path = $folder.'/'.$name;
            }
            $files[$path] = $entry;
        }

        // Drop tracking rows for files that no longer exist in the volume (for
        // example removed through the Files tab or SFTP).
        $existingPaths = array_keys($files);
        $staleQuery = ModrinthInstall::where('game_server_id', $server->id)->where('folder', $folder);
        if ($existingPaths === []) {
            $staleQuery->delete();
        } else {
            $staleQuery->whereNotIn('file_path', $existingPaths)->delete();
        }

        $tracked = ModrinthInstall::where('game_server_id', $server->id)
            ->where('folder', $folder)
            ->get()
            ->keyBy('file_path');

        $items = [];
        foreach ($files as $path => $entry) {
            /** @var ModrinthInstall|null $install */
            $install = $tracked->get($path);
            $item = [
                'path' => $path,
                'name' => (string) ($entry['name'] ?? basename($path)),
                'size' => (int) ($entry['size'] ?? 0),
                'modified_at' => $entry['modified_at'] ?? null,
                'tracked' => $install !== null,
                'install_id' => $install?->id,
                'project_id' => $install?->project_id,
                'project_slug' => $install?->project_slug,
                'project_title' => $install?->project_title,
                'project_type' => $install?->project_type,
                'version_id' => $install?->version_id,
                'version_number' => $install?->version_number,
                'version_name' => $install?->version_name,
                'icon_url' => $install?->icon_url,
                'installed_at' => $install?->installed_at?->toIso8601String(),
                'sha1' => $install?->sha1,
                'update_available' => false,
                'latest_version' => null,
            ];

            if ($install !== null && $checkUpdates) {
                $latest = $this->latestVersionFor($install->project_id, $profile['loaders'], $profile['game_version']);
                if ($latest !== null && (string) $latest['id'] !== (string) $install->version_id) {
                    $item['update_available'] = true;
                    $item['latest_version'] = [
                        'id' => (string) $latest['id'],
                        'version_number' => (string) ($latest['version_number'] ?? $latest['name'] ?? $latest['id']),
                        'version_name' => isset($latest['name']) ? (string) $latest['name'] : null,
                        'version_type' => isset($latest['version_type']) ? (string) $latest['version_type'] : null,
                        'date_published' => $latest['date_published'] ?? null,
                    ];
                }
            }
            $items[] = $item;
        }

        usort($items, function (array $a, array $b): int {
            $left = strtolower((string) ($a['project_title'] ?: $a['name']));
            $right = strtolower((string) ($b['project_title'] ?: $b['name']));

            return $left <=> $right;
        });

        return [
            'supported' => true,
            'folder' => $folder,
            'folders' => [$folder],
            'loader' => $profile['loader'],
            'loader_label' => $profile['loader_label'],
            'game_version' => $profile['game_version'],
            'items' => $items,
            'checked_updates' => $checkUpdates,
        ];
    }

    /**
     * Latest compatible version of a project for the given loaders / game version.
     *
     * @param  string[]  $loaders
     * @return array<string, mixed>|null
     */
    protected function latestVersionFor(string $projectId, array $loaders, ?string $gameVersion): ?array
    {
        $cacheKey = 'modrinth:latest:'.sha1((string) json_encode([$projectId, $loaders, $gameVersion]));
        try {
            $cached = Cache::remember($cacheKey, 600, function () use ($projectId, $loaders, $gameVersion) {
                $versions = $this->client->projectVersions($projectId, $loaders, $gameVersion ? [$gameVersion] : [], false);
                foreach ($versions as $version) {
                    if (is_array($version) && ! empty($version['id'])) {
                        return [
                            'id' => (string) $version['id'],
                            'version_number' => $version['version_number'] ?? null,
                            'name' => $version['name'] ?? null,
                            'version_type' => $version['version_type'] ?? null,
                            'date_published' => $version['date_published'] ?? null,
                        ];
                    }
                }

                return [];
            });
        } catch (Throwable) {
            return null;
        }

        return is_array($cached) && ! empty($cached['id']) ? $cached : null;
    }

    /**
     * @return array<string, mixed>
     */
    public function uninstall(GameServer $server, string $rawPath): array
    {
        $path = $this->normalizeVolumePath($rawPath);
        if (! $this->isRemovableModrinthPath($path)) {
            throw new OperationException('Only files inside the plugins/ or mods/ folders can be removed from the Modrinth manager. Use the Files tab for other files.');
        }
        $server->loadMissing('node');
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The game server node is not available.');
        }
        $volume = $this->games->volumeNameFor($server);
        AgentClient::for($node)->request('POST', '/v1/volumes/'.rawurlencode($volume).'/files/delete', json: ['path' => $path]);
        $trackedRemoved = ModrinthInstall::where('game_server_id', $server->id)->where('file_path', $path)->delete();
        ActivityLogger::log('game.modrinth_uninstalled', "Removed {$path} from {$server->name}", $server, ['path' => $path, 'tracked_removed' => $trackedRemoved]);

        return ['removed' => true, 'path' => $path, 'tracked_removed' => $trackedRemoved, 'restart_required' => true];
    }

    protected function normalizeVolumePath(string $raw): string
    {
        $raw = str_replace('\\', '/', trim($raw));
        if ($raw === '' || str_contains($raw, "\0") || str_starts_with($raw, '/') || preg_match('#^[A-Za-z]:/#', $raw)) {
            throw new OperationException('Invalid file path.');
        }
        $parts = explode('/', $raw);
        foreach ($parts as $part) {
            if ($part === '' || $part === '.' || $part === '..' || str_starts_with($part, '.cloud-panel-tmp') || preg_match('/[\x00-\x1F\x7F]/', $part)) {
                throw new OperationException('Invalid file path.');
            }
        }
        if (count($parts) < 2) {
            throw new OperationException('Only files inside the plugins/ or mods/ folders can be removed from the Modrinth manager.');
        }

        return implode('/', $parts);
    }

    protected function isRemovableModrinthPath(string $path): bool
    {
        return preg_match('#^(plugins|mods)/#', $path) === 1;
    }

    // ---------------------------------------------------------------------
    // Modpacks (.mrpack)
    // ---------------------------------------------------------------------

    /**
     * Validate a modpack version for this server and queue its installation.
     *
     * @return array<string, mixed>
     */
    public function queueModpackInstall(GameServer $server, string $versionId): array
    {
        $profile = $this->requireProfile($server);
        if (! $profile['modpack']) {
            throw new OperationException('Modpacks can only be installed on Fabric, Quilt, Forge or NeoForge servers. This server runs '.$profile['loader_label'].'.');
        }
        $server->loadMissing('node');
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The game server node is not available.');
        }

        [$version, $project] = $this->resolveModpack($profile, $versionId);
        $file = $this->selectModpackFile($version);
        if ($file === null) {
            throw new OperationException('This modpack version has no .mrpack file to install.');
        }
        $this->assertFileSize($file, (string) ($project['title'] ?? 'Modpack'));

        $record = GameServerModpackInstall::create([
            'game_server_id' => $server->id,
            'project_id' => (string) $project['id'],
            'project_slug' => isset($project['slug']) && is_string($project['slug']) ? $project['slug'] : null,
            'project_title' => (string) ($project['title'] ?? $project['slug'] ?? 'Modpack'),
            'version_id' => (string) $version['id'],
            'version_number' => Str::limit((string) ($version['version_number'] ?? $version['name'] ?? $version['id']), 70, ''),
            'version_name' => isset($version['name']) && is_string($version['name']) ? Str::limit($version['name'], 240, '') : null,
            'icon_url' => isset($project['icon_url']) && is_string($project['icon_url']) ? $project['icon_url'] : null,
            'file_name' => $this->safeModpackFileName((string) ($file['filename'] ?? 'modpack.mrpack')),
            'status' => 'queued',
            'total_files' => 0,
            'completed_files' => 0,
            'current_step' => 'Waiting for a queue worker to pick up the installation…',
            'log' => '',
        ]);

        ActivityLogger::log('game.modrinth_modpack_queued', "Modpack {$record->project_title} {$record->version_number} installation queued for {$server->name}", $server, [
            'install_id' => $record->id,
            'project_id' => $record->project_id,
            'version_id' => $record->version_id,
        ]);
        InstallModpackJob::dispatch($record->id);

        return $this->formatModpackInstall($record->fresh());
    }

    /**
     * Recent modpack installations for the server (newest first).
     *
     * @return array<int, array<string, mixed>>
     */
    public function modpackInstalls(GameServer $server): array
    {
        return GameServerModpackInstall::where('game_server_id', $server->id)
            ->orderByDesc('created_at')
            ->limit(10)
            ->get()
            ->map(fn (GameServerModpackInstall $record) => $this->formatModpackInstall($record))
            ->all();
    }

    /** @return array<string, mixed> */
    protected function formatModpackInstall(GameServerModpackInstall $record): array
    {
        $payload = $record->toArray();
        $log = (string) ($payload['log'] ?? '');
        if (strlen($log) > 8000) {
            $payload['log'] = "...\n".substr($log, -8000);
        }

        return $payload;
    }

    /**
     * Validate the Modrinth modpack version against the server loader and
     * detected Minecraft version.
     *
     * @param  array<string, mixed>  $profile
     * @return array{0: array<string, mixed>, 1: array<string, mixed>}
     */
    protected function resolveModpack(array $profile, string $versionId): array
    {
        $version = $this->client->version($versionId);
        $projectId = (string) ($version['project_id'] ?? '');
        if ($projectId === '') {
            throw new OperationException('Modrinth returned an invalid modpack version.');
        }
        $project = $this->client->project($projectId);
        if (($project['project_type'] ?? '') !== 'modpack') {
            throw new OperationException((string) ($project['title'] ?? 'This project').' is not a modpack.');
        }
        $versionLoaders = array_map('strtolower', array_filter((array) ($version['loaders'] ?? []), 'is_string'));
        if (array_intersect($versionLoaders, $profile['loaders']) === []) {
            $names = $versionLoaders !== [] ? implode(', ', $versionLoaders) : 'unknown';
            throw new OperationException("This modpack version is built for {$names}, but the server runs {$profile['loader_label']}.");
        }
        $gameVersions = array_values(array_filter((array) ($version['game_versions'] ?? []), 'is_string'));
        $serverVersion = $profile['game_version'];
        if ($serverVersion !== null && $gameVersions !== [] && ! in_array($serverVersion, $gameVersions, true)) {
            throw new OperationException('This modpack version is for Minecraft '.implode(', ', array_slice($gameVersions, 0, 5)).", but this server is configured for Minecraft {$serverVersion}. Change the VERSION variable in Startup & settings to a matching version first, then reinstall the server before installing the modpack.");
        }

        return [$version, $project];
    }

    /** @param array<string, mixed> $version @return array<string, mixed>|null */
    protected function selectModpackFile(array $version): ?array
    {
        $files = array_values(array_filter((array) ($version['files'] ?? []), 'is_array'));
        foreach ($files as $file) {
            if (strtolower(pathinfo((string) ($file['filename'] ?? ''), PATHINFO_EXTENSION)) === 'mrpack' && ($file['primary'] ?? false) === true) {
                return $file;
            }
        }
        foreach ($files as $file) {
            if (strtolower(pathinfo((string) ($file['filename'] ?? ''), PATHINFO_EXTENSION)) === 'mrpack') {
                return $file;
            }
        }

        return null;
    }

    /** @param array<string, mixed> $hashes */
    protected static function hasUsableHash(array $hashes): bool
    {
        foreach (['sha512', 'sha1'] as $algo) {
            if (isset($hashes[$algo]) && is_string($hashes[$algo]) && trim($hashes[$algo]) !== '') {
                return true;
            }
        }

        return false;
    }

    protected function safeModpackFileName(string $raw): string
    {
        $name = basename(str_replace('\\', '/', $raw));
        $name = preg_replace('/[^A-Za-z0-9._+()\[\] -]/', '_', $name) ?? 'modpack.mrpack';
        $name = ltrim($name, '.');

        return $name !== '' ? Str::limit($name, 180, '') : 'modpack.mrpack';
    }

    /**
     * Run a queued modpack installation. Extracts modrinth.index.json and the
     * overrides from the .mrpack archive, downloads every server-side file
     * (verifying hashes) and uploads them into the server's volume, then
     * applies overrides/ and server-overrides/.
     */
    public function runModpackInstall(string $installId): void
    {
        $record = GameServerModpackInstall::find($installId);
        if (! $record || ! in_array($record->status, ['queued', 'installing'], true)) {
            return;
        }
        $server = GameServer::with(['node', 'template'])->find($record->game_server_id);
        $log = [];
        $appendLog = function (string $line) use (&$log): void {
            $log[] = '['.now()->format('H:i:s').'] '.$line;
        };
        $appendLog('Starting modpack installation');
        $record->update([
            'status' => 'installing',
            'started_at' => now(),
            'error' => null,
            'current_step' => 'Resolving modpack metadata',
            'log' => implode("\n", $log),
        ]);

        $workDir = null;
        $zip = null;
        $zipOpen = false;

        try {
            if (! $server) {
                throw new OperationException('The game server no longer exists.');
            }
            $profile = $this->profile($server);
            if (! $profile['supported'] || ! $profile['modpack']) {
                throw new OperationException($profile['reason'] ?? 'Modpacks can only be installed on Fabric, Quilt, Forge or NeoForge servers.');
            }
            $server->loadMissing('node');
            $node = $server->node;
            if (! $node || ! $node->isHealthy()) {
                throw new OperationException('The game server node is not available.');
            }

            [$version, $project] = $this->resolveModpack($profile, $record->version_id);
            if ((string) ($version['project_id'] ?? '') !== (string) $record->project_id) {
                throw new OperationException('The queued modpack version does not match the recorded project.');
            }
            $file = $this->selectModpackFile($version);
            if ($file === null) {
                throw new OperationException('This modpack version has no .mrpack file to install.');
            }
            $this->assertFileSize($file, (string) ($project['title'] ?? 'Modpack'));
            $url = $this->versionFileUrl($file);
            $hashes = is_array($file['hashes'] ?? null) ? $file['hashes'] : [];
            if (! self::hasUsableHash($hashes)) {
                throw new OperationException('The modpack archive has no checksum hash in Modrinth metadata, so it cannot be verified safely.');
            }

            $workDir = $this->tempPath('modpack');
            File::ensureDirectoryExists($workDir, 0775, true);
            $archivePath = $workDir.DIRECTORY_SEPARATOR.'pack.mrpack';

            $record->update(['current_step' => 'Downloading modpack archive']);
            $appendLog('Downloading '.($file['filename'] ?? 'modpack.mrpack'));
            $this->client->download(
                $url,
                $archivePath,
                isset($hashes['sha512']) ? (string) $hashes['sha512'] : null,
                isset($hashes['sha1']) ? (string) $hashes['sha1'] : null,
                self::MAX_FILE_BYTES,
            );
            $appendLog('Downloaded and verified the .mrpack archive');

            // ---- Parse the archive ----
            $zip = new ZipArchive;
            if ($zip->open($archivePath) !== true) {
                throw new OperationException('The downloaded file is not a valid .mrpack archive.');
            }
            $zipOpen = true;
            if ($zip->numFiles > 6000) {
                throw new OperationException('The modpack archive contains too many files.');
            }
            $indexStat = $zip->statName('modrinth.index.json');
            $maxIndexBytes = 5 * 1024 * 1024;
            if (! $indexStat || (int) ($indexStat['size'] ?? 0) > $maxIndexBytes) {
                throw new OperationException('The modpack archive is missing a valid modrinth.index.json.');
            }
            $indexStream = $zip->getStream('modrinth.index.json');
            if ($indexStream === false) {
                throw new OperationException('The modpack archive is missing a valid modrinth.index.json.');
            }
            // Bound the read by the actual stream length too: a zip bomb can lie
            // about the uncompressed size in the central directory.
            $indexJson = stream_get_contents($indexStream, $maxIndexBytes + 1);
            fclose($indexStream);
            if (! is_string($indexJson) || strlen($indexJson) > $maxIndexBytes) {
                throw new OperationException('The modpack index is too large or unreadable.');
            }
            $index = json_decode($indexJson, true);
            if (! is_array($index)) {
                throw new OperationException('The modpack index is not valid JSON.');
            }
            if ((int) ($index['formatVersion'] ?? 1) !== 1) {
                throw new OperationException('Unsupported modpack format version. Only formatVersion 1 .mrpack packs are supported.');
            }
            if (isset($index['game']) && is_string($index['game']) && $index['game'] !== 'minecraft') {
                throw new OperationException('Only Minecraft modpacks are supported.');
            }
            $rawFiles = $index['files'] ?? [];
            if (! is_array($rawFiles) || count($rawFiles) > 3000) {
                throw new OperationException('The modpack index lists too many files.');
            }

            $indexFiles = [];
            $skippedClientFiles = 0;
            foreach ($rawFiles as $entry) {
                if (! is_array($entry)) {
                    continue;
                }
                $env = is_array($entry['env'] ?? null) ? $entry['env'] : [];
                if (($env['server'] ?? null) === 'unsupported') {
                    $skippedClientFiles++;

                    continue;
                }
                $path = self::safeRelativePath((string) ($entry['path'] ?? ''));
                if ($path === null) {
                    throw new OperationException('The modpack index contains an unsafe file path.');
                }
                $downloads = [];
                foreach ((array) ($entry['downloads'] ?? []) as $candidate) {
                    if (is_string($candidate)) {
                        $downloads[] = $candidate;
                    }
                }
                if ($downloads === []) {
                    throw new OperationException("Modpack file {$path} has no download URL.");
                }
                $entryHashes = is_array($entry['hashes'] ?? null) ? $entry['hashes'] : [];
                if (! self::hasUsableHash($entryHashes)) {
                    throw new OperationException("Modpack file {$path} has no checksum hash in the modpack index.");
                }
                $indexFiles[$path] = [
                    'path' => $path,
                    'downloads' => $downloads,
                    'hashes' => $entryHashes,
                    'size' => isset($entry['fileSize']) ? (int) $entry['fileSize'] : null,
                ];
            }

            // Collect overrides/ first, then server-overrides/ so server files win.
            $overrides = [];
            $serverOverrides = [];
            $overrideBytes = 0;
            for ($i = 0; $i < $zip->numFiles; $i++) {
                $stat = $zip->statIndex($i);
                if (! $stat) {
                    continue;
                }
                $name = str_replace('\\', '/', (string) $stat['name']);
                if (str_ends_with($name, '/')) {
                    continue;
                }
                $prefix = null;
                if (str_starts_with($name, 'overrides/')) {
                    $prefix = 'overrides/';
                } elseif (str_starts_with($name, 'server-overrides/')) {
                    $prefix = 'server-overrides/';
                } else {
                    continue;
                }
                $relative = self::safeRelativePath(substr($name, strlen($prefix)));
                if ($relative === null) {
                    throw new OperationException('The modpack overrides contain an unsafe file path.');
                }
                $size = (int) ($stat['size'] ?? 0);
                if ($size > self::MAX_FILE_BYTES) {
                    throw new OperationException("Override file {$relative} is larger than the 100 MB upload limit.");
                }
                $overrideBytes += $size;
                if ($overrideBytes > 1024 * 1024 * 1024) {
                    throw new OperationException('The modpack overrides expand beyond the allowed size (1 GB).');
                }
                if ($prefix === 'overrides/') {
                    $overrides[$relative] = ['entry' => $name];
                } else {
                    $serverOverrides[$relative] = ['entry' => $name];
                }
            }
            $overrideFiles = array_merge($overrides, $serverOverrides);

            $totalFiles = count($indexFiles) + count($overrideFiles);
            $record->update(['total_files' => $totalFiles, 'completed_files' => 0, 'current_step' => 'Preparing uploads']);
            $appendLog('Archive contains '.count($indexFiles).' server files, '.count($overrideFiles).' override files and '.$skippedClientFiles.' client-only files (skipped)');

            $agent = AgentClient::for($node);
            $volume = $this->games->volumeNameFor($server);
            $uploadEndpoint = '/v1/volumes/'.rawurlencode($volume).'/files';

            // ---- Download + upload server files listed in modrinth.index.json ----
            $done = 0;
            $warnings = [];
            foreach ($indexFiles as $path => $entry) {
                if ($entry['size'] !== null && $entry['size'] > self::MAX_FILE_BYTES) {
                    throw new OperationException("Modpack file {$path} is larger than the 100 MB upload limit supported by the panel.");
                }
                $downloadUrl = null;
                foreach ($entry['downloads'] as $candidate) {
                    if ($this->client->isAllowedDownloadUrl($candidate)) {
                        $downloadUrl = $candidate;
                        break;
                    }
                }
                if ($downloadUrl === null) {
                    throw new OperationException("Modpack file {$path} points to an untrusted download host.");
                }
                $record->update(['current_step' => 'Downloading '.$path.' ('.($done + 1).'/'.$totalFiles.')']);
                $tmpFile = $workDir.DIRECTORY_SEPARATOR.'file-'.Str::random(10).'.bin';
                try {
                    $this->client->download(
                        $downloadUrl,
                        $tmpFile,
                        isset($entry['hashes']['sha512']) ? (string) $entry['hashes']['sha512'] : null,
                        isset($entry['hashes']['sha1']) ? (string) $entry['hashes']['sha1'] : null,
                        self::MAX_FILE_BYTES,
                    );
                    $agent->uploadFile('PUT', $uploadEndpoint, ['path' => $path], $tmpFile, 300);
                } finally {
                    @unlink($tmpFile);
                }
                $done++;
                $appendLog('Installed '.$path);
                $record->update([
                    'completed_files' => $done,
                    'current_step' => 'Installed '.$path,
                    'log' => implode("\n", $log),
                ]);
            }

            // ---- Apply overrides/ and server-overrides/ ----
            foreach ($overrideFiles as $relative => $meta) {
                $record->update(['current_step' => 'Applying override '.$relative.' ('.($done + 1).'/'.$totalFiles.')']);
                $stream = $zip->getStream((string) $meta['entry']);
                if ($stream === false) {
                    throw new OperationException("Unable to read override {$relative} from the modpack archive.");
                }
                $tmpFile = $workDir.DIRECTORY_SEPARATOR.'override-'.Str::random(10).'.bin';
                $out = fopen($tmpFile, 'wb');
                if ($out === false) {
                    fclose($stream);
                    throw new OperationException("Unable to stage override {$relative}.");
                }
                $copied = stream_copy_to_stream($stream, $out, self::MAX_FILE_BYTES + 1);
                fclose($stream);
                fclose($out);
                if ($copied === false) {
                    @unlink($tmpFile);
                    throw new OperationException("Unable to extract override {$relative}.");
                }
                if ($copied > self::MAX_FILE_BYTES) {
                    @unlink($tmpFile);
                    throw new OperationException("Override file {$relative} is larger than the 100 MB upload limit.");
                }
                try {
                    $agent->uploadFile('PUT', $uploadEndpoint, ['path' => $relative], $tmpFile, 300);
                } finally {
                    @unlink($tmpFile);
                }
                $done++;
                $appendLog('Applied override '.$relative);
                $record->update([
                    'completed_files' => $done,
                    'current_step' => 'Applied override '.$relative,
                    'log' => implode("\n", $log),
                ]);
            }

            $summary = [
                'files_installed' => count($indexFiles),
                'overrides_applied' => count($overrideFiles),
                'skipped_client_files' => $skippedClientFiles,
                'warnings' => $warnings,
            ];
            $appendLog('Modpack installation complete. Restart the server to load it.');
            $record->update([
                'status' => 'completed',
                'completed_files' => $totalFiles,
                'current_step' => 'Completed',
                'summary' => $summary,
                'finished_at' => now(),
                'error' => null,
                'log' => implode("\n", $log),
            ]);
            ActivityLogger::log('game.modrinth_modpack_installed', "Modpack {$record->project_title} {$record->version_number} installed on {$server->name}", $server, $summary + [
                'install_id' => $record->id,
                'version_id' => $record->version_id,
            ]);
        } catch (Throwable $e) {
            $message = Str::limit($e->getMessage(), 1500);
            $log[] = '['.now()->format('H:i:s').'] ERROR: '.$message;
            $record->update([
                'status' => 'failed',
                'error' => $message,
                'current_step' => 'Failed',
                'finished_at' => now(),
                'log' => Str::limit(implode("\n", $log), 60000, ''),
            ]);
            if ($server) {
                ActivityLogger::log('game.modrinth_modpack_failed', "Modpack installation failed on {$server->name}: ".Str::limit($message, 200), $server, ['install_id' => $record->id]);
            }
            Log::warning('Modpack installation failed', ['install_id' => $record->id, 'error' => $e->getMessage()]);
        } finally {
            if ($zipOpen && $zip instanceof ZipArchive) {
                try {
                    $zip->close();
                } catch (Throwable) {
                }
            }
            if ($workDir !== null) {
                try {
                    File::deleteDirectory($workDir);
                } catch (Throwable) {
                }
            }
        }
    }

    /**
     * Normalize and validate a path inside a modpack archive or override entry.
     * Returns null for absolute paths, traversal, drive letters or control chars.
     */
    public static function safeRelativePath(string $raw): ?string
    {
        $path = str_replace('\\', '/', trim($raw));
        if ($path === '' || str_contains($path, "\0") || str_starts_with($path, '/') || preg_match('#^[A-Za-z]:/#', $path)) {
            return null;
        }
        $clean = [];
        foreach (explode('/', $path) as $part) {
            if ($part === '' || $part === '.') {
                continue;
            }
            if ($part === '..' || str_starts_with($part, '.cloud-panel-tmp') || strlen($part) > 255) {
                return null;
            }
            if (preg_match('/[\x00-\x1F\x7F]/', $part)) {
                return null;
            }
            $clean[] = $part;
        }
        if ($clean === []) {
            return null;
        }
        $normalized = implode('/', $clean);

        return strlen($normalized) <= 400 ? $normalized : null;
    }

    // ---------------------------------------------------------------------
    // Temp files
    // ---------------------------------------------------------------------

    protected function tempRoot(): string
    {
        $root = storage_path('app/modrinth');
        File::ensureDirectoryExists($root, 0775, true);

        return $root;
    }

    protected function tempPath(string $prefix): string
    {
        $root = $this->tempRoot();
        if ($prefix === 'modpack') {
            // runModpackInstall treats this as a work directory and creates it.
            return $root.DIRECTORY_SEPARATOR.'modpack-'.bin2hex(random_bytes(8));
        }

        return $root.DIRECTORY_SEPARATOR.$prefix.'-'.bin2hex(random_bytes(10)).'.tmp';
    }
}
