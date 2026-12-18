<?php

use App\Http\Controllers\Api\AddonController;
use App\Http\Controllers\Api\AppCatalogController;
use App\Http\Controllers\Api\AuthController;
use App\Http\Controllers\Api\BackupController;
use App\Http\Controllers\Api\CloudflareController;
use App\Http\Controllers\Api\ContainerController;
use App\Http\Controllers\Api\DatabaseController;
use App\Http\Controllers\Api\DatabaseQueryController;
use App\Http\Controllers\Api\DeployHookController;
use App\Http\Controllers\Api\DomainController;
use App\Http\Controllers\Api\EnvGroupController;
use App\Http\Controllers\Api\FileController;
use App\Http\Controllers\Api\GameServerController;
use App\Http\Controllers\Api\InfrastructureController;
use App\Http\Controllers\Api\MinecraftToolsController;
use App\Http\Controllers\Api\ModrinthController;
use App\Http\Controllers\Api\NodeController;
use App\Http\Controllers\Api\OverviewController;
use App\Http\Controllers\Api\ProjectController;
use App\Http\Controllers\Api\ScheduledTaskController;
use App\Http\Controllers\Api\SettingsController;
use App\Http\Controllers\Api\TemplateController;
use App\Http\Controllers\Api\TerminalController;
use App\Http\Controllers\Api\UptimeMonitorController;
use App\Http\Controllers\Api\WebhookController;
use Illuminate\Support\Facades\Route;

/*
|--------------------------------------------------------------------------
| Public endpoints (no session; secrets/signatures still required where relevant)
|--------------------------------------------------------------------------
*/
Route::get('/health', fn () => response()->json(['data' => [
    'status' => 'ok',
    'service' => 'cloud-panel-api',
    'version' => '1.0.0',
    'time' => now()->toIso8601String(),
]]));

Route::post('/webhooks/github/{project}', [WebhookController::class, 'github'])->middleware('throttle:60,1');
Route::post('/webhooks/gitlab/{project}', [WebhookController::class, 'gitlab'])->middleware('throttle:60,1');
Route::post('/webhooks/generic/{project}', [WebhookController::class, 'generic'])->middleware('throttle:60,1');
Route::post('/webhooks/deploy/{token}', [WebhookController::class, 'deployHook'])->where('token', '[A-Za-z0-9]{32,80}')->middleware('throttle:60,1');
Route::get('/nodes/install.sh', [NodeController::class, 'installScript']);
Route::get('/nodes/join/{token}', [NodeController::class, 'joinScript'])->where('token', '[A-Za-z0-9]{32,128}')->middleware('throttle:30,1');
Route::get('/nodes/agent-bundle.tar.gz', [NodeController::class, 'agentBundle'])->middleware('throttle:30,1');
Route::post('/nodes/register', [NodeController::class, 'register'])->middleware('throttle:20,1');

Route::prefix('auth')->group(function () {
    Route::post('/login', [AuthController::class, 'login']);
    Route::post('/two-factor-challenge', [AuthController::class, 'twoFactorChallenge']);
    Route::post('/passkeys/login/options', [AuthController::class, 'passkeyLoginOptions'])->middleware('throttle:30,1');
    Route::post('/passkeys/login', [AuthController::class, 'passkeyLogin']);
});

/*
|--------------------------------------------------------------------------
| Private panel API: admin-only, session (Sanctum SPA) or personal API token
|--------------------------------------------------------------------------
*/
Route::middleware(['auth:sanctum', 'admin'])->group(function () {
    // Auth & account
    Route::get('/auth/me', [AuthController::class, 'me']);
    Route::post('/auth/logout', [AuthController::class, 'logout']);
    Route::post('/auth/password', [AuthController::class, 'changePassword']);
    Route::post('/auth/two-factor/setup', [AuthController::class, 'setupTwoFactor'])->middleware('throttle:10,1');
    Route::post('/auth/two-factor/enable', [AuthController::class, 'enableTwoFactor'])->middleware('throttle:10,1');
    Route::post('/auth/two-factor/disable', [AuthController::class, 'disableTwoFactor'])->middleware('throttle:10,1');
    Route::get('/auth/sessions', [AuthController::class, 'sessions']);
    Route::delete('/auth/sessions/{session}', [AuthController::class, 'destroySession']);
    Route::get('/auth/passkeys', [AuthController::class, 'passkeys']);
    Route::post('/auth/passkeys/register/options', [AuthController::class, 'passkeyRegisterOptions'])->middleware('throttle:10,1');
    Route::post('/auth/passkeys/register', [AuthController::class, 'passkeyRegister'])->middleware('throttle:10,1');
    Route::delete('/auth/passkeys/{passkey}', [AuthController::class, 'destroyPasskey'])->whereNumber('passkey');
    Route::get('/tokens', [AuthController::class, 'tokens']);
    Route::post('/tokens', [AuthController::class, 'createToken']);
    Route::delete('/tokens/{token}', [AuthController::class, 'destroyToken'])->whereNumber('token');

    // Overview, monitoring, alerts, audit
    Route::get('/overview', [OverviewController::class, 'overview']);
    Route::get('/monitoring', [OverviewController::class, 'monitoring']);
    Route::get('/alerts', [OverviewController::class, 'alerts']);
    Route::post('/alerts/{alert}/acknowledge', [OverviewController::class, 'acknowledgeAlert']);
    Route::post('/alerts/{alert}/resolve', [OverviewController::class, 'resolveAlert']);
    Route::get('/activity', [OverviewController::class, 'activity']);

    // Deployments (global)
    Route::get('/deployments', [ProjectController::class, 'allDeployments']);

    // Projects
    Route::get('/projects', [ProjectController::class, 'index']);
    Route::post('/projects', [ProjectController::class, 'store']);
    Route::post('/projects/detect-archive', [ProjectController::class, 'detectArchive']);
    Route::post('/projects/detect-source', [ProjectController::class, 'detectSource']);
    Route::get('/projects/{project}', [ProjectController::class, 'show']);
    Route::match(['put', 'patch'], '/projects/{project}', [ProjectController::class, 'update']);
    Route::delete('/projects/{project}', [ProjectController::class, 'destroy']);
    Route::post('/projects/{project}/detect', [ProjectController::class, 'detectProject']);
    Route::post('/projects/{project}/deploy', [ProjectController::class, 'deploy']);
    Route::post('/projects/{project}/deploy-from-files', [ProjectController::class, 'deployFromFiles']);
    Route::post('/projects/{project}/redeploy', [ProjectController::class, 'deploy']);
    Route::post('/projects/{project}/rebuild', [ProjectController::class, 'rebuild']);
    Route::post('/projects/{project}/rollback', [ProjectController::class, 'rollback']);
    Route::post('/projects/{project}/start', [ProjectController::class, 'start']);
    Route::post('/projects/{project}/stop', [ProjectController::class, 'stop']);
    Route::post('/projects/{project}/restart', [ProjectController::class, 'restart']);
    Route::get('/projects/{project}/logs', [ProjectController::class, 'logs']);
    Route::get('/projects/{project}/deployments', [ProjectController::class, 'deployments']);
    Route::get('/projects/{project}/deployments/{deployment}', [ProjectController::class, 'deploymentShow']);
    Route::post('/projects/{project}/deployments/{deployment}/cancel', [ProjectController::class, 'cancelDeployment']);
    Route::post('/projects/{project}/source', [ProjectController::class, 'uploadSource']);
    Route::post('/projects/{project}/sftp', [ProjectController::class, 'enableSftp']);
    Route::post('/projects/{project}/auto-domain', [DomainController::class, 'autoProvision']);
    Route::post('/projects/{project}/sftp/reveal', [ProjectController::class, 'revealSftp']);
    Route::post('/projects/{project}/sftp/rotate', [ProjectController::class, 'rotateSftp']);
    Route::delete('/projects/{project}/sftp', [ProjectController::class, 'disableSftp']);
    Route::get('/projects/{project}/environment', [ProjectController::class, 'environmentVariables']);
    Route::post('/projects/{project}/environment', [ProjectController::class, 'storeEnvironmentVariable']);
    Route::post('/projects/{project}/environment/import', [ProjectController::class, 'importEnvironmentVariables']);
    Route::get('/projects/{project}/environment/export', [ProjectController::class, 'exportEnvironmentVariables']);
    Route::patch('/projects/{project}/environment/{variable}', [ProjectController::class, 'updateEnvironmentVariable']);
    Route::delete('/projects/{project}/environment/{variable}', [ProjectController::class, 'destroyEnvironmentVariable']);
    Route::get('/projects/{project}/deploy-hook', [DeployHookController::class, 'show']);
    Route::post('/projects/{project}/deploy-hook/rotate', [DeployHookController::class, 'rotate']);
    Route::delete('/projects/{project}/deploy-hook', [DeployHookController::class, 'destroy']);
    Route::get('/projects/{project}/env-groups', [EnvGroupController::class, 'projectGroups']);
    Route::put('/projects/{project}/env-groups', [EnvGroupController::class, 'syncProject']);

    // Shared environment groups
    Route::get('/env-groups', [EnvGroupController::class, 'index']);
    Route::post('/env-groups', [EnvGroupController::class, 'store']);
    Route::patch('/env-groups/{envGroup}', [EnvGroupController::class, 'update']);
    Route::delete('/env-groups/{envGroup}', [EnvGroupController::class, 'destroy']);
    Route::post('/env-groups/{envGroup}/variables', [EnvGroupController::class, 'storeVariable']);
    Route::delete('/env-groups/{envGroup}/variables/{variable}', [EnvGroupController::class, 'destroyVariable']);

    // One-click self-hosted app catalog
    Route::get('/catalog', [AppCatalogController::class, 'index']);
    Route::post('/catalog/{appId}/deploy', [AppCatalogController::class, 'deploy']);

    // Uptime & endpoint monitors
    Route::get('/uptime-monitors', [UptimeMonitorController::class, 'index']);
    Route::post('/uptime-monitors', [UptimeMonitorController::class, 'store']);
    Route::patch('/uptime-monitors/{uptimeMonitor}', [UptimeMonitorController::class, 'update']);
    Route::post('/uptime-monitors/{uptimeMonitor}/check', [UptimeMonitorController::class, 'checkNow']);
    Route::delete('/uptime-monitors/{uptimeMonitor}', [UptimeMonitorController::class, 'destroy']);

    // Per-project & game server scheduled tasks (cron jobs)
    Route::get('/scheduled-tasks', [ScheduledTaskController::class, 'index']);
    Route::post('/scheduled-tasks', [ScheduledTaskController::class, 'store']);
    Route::patch('/scheduled-tasks/{scheduledTask}', [ScheduledTaskController::class, 'update']);
    Route::post('/scheduled-tasks/{scheduledTask}/run', [ScheduledTaskController::class, 'runNow']);
    Route::delete('/scheduled-tasks/{scheduledTask}', [ScheduledTaskController::class, 'destroy']);

    // Project file manager
    Route::prefix('/projects/{project}/files')->group(function () {
        Route::get('/', [FileController::class, 'projectIndex']);
        Route::get('/content', [FileController::class, 'projectContent']);
        Route::put('/content', [FileController::class, 'projectSave']);
        Route::post('/upload', [FileController::class, 'projectUpload']);
        Route::get('/download', [FileController::class, 'projectDownload']);
        Route::post('/mkdir', [FileController::class, 'projectMkdir']);
        Route::post('/delete', [FileController::class, 'projectDelete']);
        Route::post('/move', [FileController::class, 'projectMove']);
        Route::post('/chmod', [FileController::class, 'projectChmod']);
        Route::post('/unzip', [FileController::class, 'projectUnzip']);
        Route::post('/zip-upload', [FileController::class, 'projectZipUpload']);
    });

    // Installable project add-ons (FFmpeg, aria2, ImageMagick, headless browsers)
    Route::get('/addons', [AddonController::class, 'index']);

    // Runtime templates
    Route::get('/runtime-templates', [TemplateController::class, 'runtimeIndex']);
    Route::post('/runtime-templates', [TemplateController::class, 'runtimeStore']);
    Route::get('/runtime-templates/{runtimeTemplate}', [TemplateController::class, 'runtimeShow']);
    Route::patch('/runtime-templates/{runtimeTemplate}', [TemplateController::class, 'runtimeUpdate']);
    Route::delete('/runtime-templates/{runtimeTemplate}', [TemplateController::class, 'runtimeDestroy']);

    // Nodes
    Route::get('/nodes', [NodeController::class, 'index']);
    Route::post('/nodes', [NodeController::class, 'store']);
    Route::post('/nodes/join-token', [NodeController::class, 'createJoinToken']);
    Route::get('/nodes/{node}', [NodeController::class, 'show']);
    Route::match(['put', 'patch'], '/nodes/{node}', [NodeController::class, 'update']);
    Route::delete('/nodes/{node}', [NodeController::class, 'destroy']);
    Route::post('/nodes/{node}/heartbeat', [NodeController::class, 'heartbeat']);
    Route::get('/nodes/{node}/containers', [NodeController::class, 'containers']);
    Route::get('/nodes/{node}/docker-disk', [NodeController::class, 'dockerDisk']);
    Route::post('/nodes/{node}/prune', [NodeController::class, 'prune']);
    Route::get('/nodes/{node}/firewall', [NodeController::class, 'firewall']);
    Route::post('/nodes/{node}/firewall/rules', [NodeController::class, 'firewallRule']);
    Route::post('/nodes/{node}/firewall/rules/delete', [NodeController::class, 'firewallDeleteRule']);
    Route::get('/nodes/{node}/fail2ban', [NodeController::class, 'fail2ban']);
    Route::post('/nodes/{node}/fail2ban/unban', [NodeController::class, 'fail2banUnban']);
    Route::post('/nodes/{node}/fail2ban/action', [NodeController::class, 'fail2banAction']);

    // Infrastructure providers & SSH keys
    Route::get('/infrastructure/providers', [InfrastructureController::class, 'providers']);
    Route::post('/infrastructure/providers', [InfrastructureController::class, 'storeProvider']);
    Route::patch('/infrastructure/providers/{provider}', [InfrastructureController::class, 'updateProvider']);
    Route::delete('/infrastructure/providers/{provider}', [InfrastructureController::class, 'destroyProvider']);
    Route::get('/infrastructure/ssh-keys', [InfrastructureController::class, 'sshKeys']);
    Route::post('/infrastructure/ssh-keys', [InfrastructureController::class, 'storeSshKey']);
    Route::delete('/infrastructure/ssh-keys/{sshKey}', [InfrastructureController::class, 'destroySshKey']);

    // Domains
    Route::get('/domains', [DomainController::class, 'index']);
    Route::post('/domains', [DomainController::class, 'store']);
    Route::get('/domains/{domain}', [DomainController::class, 'show']);
    Route::match(['put', 'patch'], '/domains/{domain}', [DomainController::class, 'update']);
    Route::delete('/domains/{domain}', [DomainController::class, 'destroy']);
    Route::post('/domains/{domain}/verify', [DomainController::class, 'verify']);
    Route::post('/domains/{domain}/ssl', [DomainController::class, 'ssl']);
    Route::post('/domains/{domain}/ssl/issue', [DomainController::class, 'issueSsl']);
    Route::post('/domains/{domain}/ssl/verify', [DomainController::class, 'verifySsl']);
    Route::post('/domains/{domain}/custom-ssl', [DomainController::class, 'saveCustomSsl']);
    Route::post('/domains/{domain}/www-redirect', [DomainController::class, 'createWwwRedirect']);
    Route::post('/domains/{domain}/toggle', [DomainController::class, 'toggle']);

    // Cloudflare & DNS
    Route::get('/cloudflare/accounts', [CloudflareController::class, 'index']);
    Route::post('/cloudflare/accounts', [CloudflareController::class, 'store']);
    Route::post('/cloudflare/accounts/{account}/verify', [CloudflareController::class, 'verify']);
    Route::delete('/cloudflare/accounts/{account}', [CloudflareController::class, 'destroy']);
    Route::get('/cloudflare/accounts/{account}/zones', [CloudflareController::class, 'zones']);
    Route::get('/cloudflare/accounts/{account}/zones/{zone}/records', [CloudflareController::class, 'remoteRecords']);
    Route::post('/cloudflare/accounts/{account}/records', [CloudflareController::class, 'storeRecord']);
    Route::patch('/cloudflare/records/{record}', [CloudflareController::class, 'updateRecord']);
    Route::delete('/cloudflare/records/{record}', [CloudflareController::class, 'destroyRecord']);

    // Databases
    Route::get('/databases', [DatabaseController::class, 'index']);
    Route::post('/databases', [DatabaseController::class, 'store']);
    Route::get('/databases/{database}', [DatabaseController::class, 'show']);
    Route::patch('/databases/{database}', [DatabaseController::class, 'update']);
    Route::delete('/databases/{database}', [DatabaseController::class, 'destroy']);
    Route::get('/databases/{database}/logs', [DatabaseController::class, 'logs']);
    Route::post('/databases/{database}/projects', [DatabaseController::class, 'attachProject']);
    Route::delete('/databases/{database}/projects/{project}', [DatabaseController::class, 'detachProject']);
    Route::post('/databases/{database}/credentials', [DatabaseController::class, 'storeCredential']);
    Route::post('/databases/{database}/credentials/{credential}/reveal', [DatabaseController::class, 'revealCredential']);
    Route::delete('/databases/{database}/credentials/{credential}', [DatabaseController::class, 'destroyCredential']);
    Route::post('/databases/{database}/query', [DatabaseQueryController::class, 'execute']);
    Route::post('/databases/{database}/{action}', [DatabaseController::class, 'action'])->where('action', 'start|stop|restart');

    // Game templates & servers
    Route::get('/game-templates', [GameServerController::class, 'templates']);
    Route::post('/game-templates', [TemplateController::class, 'gameStore']);
    Route::patch('/game-templates/{gameTemplate}', [TemplateController::class, 'gameUpdate']);
    Route::delete('/game-templates/{gameTemplate}', [TemplateController::class, 'gameDestroy']);
    Route::get('/game-servers', [GameServerController::class, 'index']);
    Route::post('/game-servers', [GameServerController::class, 'store']);
    Route::get('/game-servers/{gameServer}', [GameServerController::class, 'show']);
    Route::patch('/game-servers/{gameServer}', [GameServerController::class, 'update']);
    Route::delete('/game-servers/{gameServer}', [GameServerController::class, 'destroy']);
    Route::post('/game-servers/{gameServer}/reinstall', [GameServerController::class, 'reinstall']);
    Route::post('/game-servers/{gameServer}/command', [GameServerController::class, 'command']);
    Route::post('/game-servers/{gameServer}/sftp/reveal', [GameServerController::class, 'revealSftp']);
    Route::get('/game-servers/{gameServer}/logs', [GameServerController::class, 'logs']);
    Route::get('/game-servers/{gameServer}/properties', [MinecraftToolsController::class, 'properties']);
    Route::put('/game-servers/{gameServer}/properties', [MinecraftToolsController::class, 'updateProperties']);
    Route::get('/game-servers/{gameServer}/players', [MinecraftToolsController::class, 'players']);
    Route::post('/game-servers/{gameServer}/players/action', [MinecraftToolsController::class, 'playerAction']);
    Route::post('/game-servers/{gameServer}/{action}', [GameServerController::class, 'action'])->where('action', 'start|stop|restart|kill');

    // Modrinth (Minecraft plugins, mods & modpacks)
    Route::prefix('/game-servers/{gameServer}/modrinth')->group(function () {
        Route::get('/context', [ModrinthController::class, 'context']);
        Route::get('/search', [ModrinthController::class, 'search']);
        Route::get('/projects/{project}', [ModrinthController::class, 'project'])->where('project', '[A-Za-z0-9_.-]{1,64}');
        Route::post('/install', [ModrinthController::class, 'install']);
        Route::get('/installed', [ModrinthController::class, 'installed']);
        Route::post('/uninstall', [ModrinthController::class, 'uninstall']);
        Route::get('/modpacks', [ModrinthController::class, 'modpacks']);
        Route::post('/modpacks', [ModrinthController::class, 'installModpack']);
    });

    Route::prefix('/game-servers/{gameServer}/files')->group(function () {
        Route::get('/', [FileController::class, 'gameIndex']);
        Route::get('/content', [FileController::class, 'gameContent']);
        Route::put('/content', [FileController::class, 'gameSave']);
        Route::post('/upload', [FileController::class, 'gameUpload']);
        Route::get('/download', [FileController::class, 'gameDownload']);
        Route::post('/mkdir', [FileController::class, 'gameMkdir']);
        Route::post('/delete', [FileController::class, 'gameDelete']);
        Route::post('/move', [FileController::class, 'gameMove']);
        Route::post('/chmod', [FileController::class, 'gameChmod']);
        Route::post('/unzip', [FileController::class, 'gameUnzip']);
        Route::post('/zip-upload', [FileController::class, 'gameZipUpload']);
    });

    // Containers
    Route::get('/containers', [ContainerController::class, 'index']);
    Route::get('/containers/{container}', [ContainerController::class, 'show']);
    Route::post('/containers/{container}/action', [ContainerController::class, 'action']);
    Route::get('/containers/{container}/logs', [ContainerController::class, 'logs']);
    Route::get('/containers/{container}/stats', [ContainerController::class, 'stats']);
    Route::delete('/containers/{container}', [ContainerController::class, 'destroy']);

    // Backups
    Route::get('/backups', [BackupController::class, 'index']);
    Route::post('/backups', [BackupController::class, 'store']);
    Route::get('/backups/{backup}', [BackupController::class, 'show']);
    Route::post('/backups/{backup}/restore', [BackupController::class, 'restore']);
    Route::get('/backups/{backup}/download', [BackupController::class, 'download']);
    Route::post('/backups/{backup}/verify', [BackupController::class, 'verify']);
    Route::delete('/backups/{backup}', [BackupController::class, 'destroy']);

    // Terminal
    Route::post('/terminal/tickets', [TerminalController::class, 'issue']);
    Route::get('/terminal/sessions', [TerminalController::class, 'sessions']);

    // Settings
    Route::get('/settings', [SettingsController::class, 'show']);
    Route::put('/settings', [SettingsController::class, 'update']);
    Route::post('/settings/test-webhook', [SettingsController::class, 'testWebhook']);
    Route::post('/settings/test-notification', [SettingsController::class, 'testNotification']);
});
