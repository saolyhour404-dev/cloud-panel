<?php

namespace App\Services;

use App\Models\Project;
use App\Services\Security\SsrfGuard;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Log;
use App\Exceptions\OperationException;
use Symfony\Component\Process\Process;
use ZipArchive;

class SourceManager
{
    /**
     * Materialise the project's source into a fresh workspace directory.
     *
     * @return array{workspace: string, commit_sha: string|null, commit_message: string|null, source: string}
     */
    public function prepare(Project $project): array
    {
        $base = rtrim((string) config('panel.build_workspace_root'), '/\\');
        $workspace = $base.DIRECTORY_SEPARATOR.$project->id.DIRECTORY_SEPARATOR.bin2hex(random_bytes(8));
        File::ensureDirectoryExists($workspace, 0775, true);

        $method = $project->deployment_method;
        $log = [];

        try {
            if (in_array($method, ['zip', 'local'], true)) {
                $archive = $project->source_archive_path;
                if (! $archive || ! is_file($archive)) {
                    throw new OperationException('No source archive has been uploaded for this project. Upload a ZIP or deploy with cloudctl first.');
                }
                $this->extractZip($archive, $workspace);

                return ['workspace' => $workspace, 'commit_sha' => null, 'commit_message' => 'Uploaded archive', 'source' => 'archive'];
            }

            if ($method === 'image') {
                return ['workspace' => $workspace, 'commit_sha' => null, 'commit_message' => 'Prebuilt image', 'source' => 'image'];
            }

            // Git-based methods: github, gitlab, git, dockerfile, docker_compose.
            if (! in_array($method, ['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'], true)) {
                throw new OperationException("Unsupported deployment method [{$method}].");
            }
            if (! $project->repo_url) {
                throw new OperationException('This project has no repository URL configured.');
            }
            $url = trim($project->repo_url);
            if ($method === 'github' && ! str_starts_with($url, 'https://')) {
                $url = 'https://github.com/'.trim($url, '/').'.git';
            }
            if ($method === 'gitlab' && ! str_starts_with($url, 'https://')) {
                $url = 'https://gitlab.com/'.trim($url, '/').'.git';
            }
            $this->cloneRepository($project, $url, $workspace);
            [$sha, $message] = $this->gitMeta($workspace);
            File::deleteDirectory($workspace.'/.git');

            return ['workspace' => $workspace, 'commit_sha' => $sha, 'commit_message' => $message, 'source' => 'git'];
        } catch (\Throwable $e) {
            File::deleteDirectory($workspace);
            throw $e;
        }
    }

    protected function cloneRepository(Project $project, string $url, string $workspace): void
    {
        SsrfGuard::assertPublicUrl($url, ['https', 'http']);
        $branch = trim((string) ($project->repo_branch ?: 'main'));
        if ($branch !== '' && (! preg_match('/^[a-zA-Z0-9._\/-]{1,120}$/', $branch) || str_starts_with($branch, '-'))) {
            throw new OperationException('Invalid branch name.');
        }

        $parent = dirname($workspace);
        $env = [
            'GIT_TERMINAL_PROMPT' => '0',
            'GIT_CONFIG_NOSYSTEM' => '1',
        ];
        $token = $project->source_token;
        if (is_string($token) && $token !== '') {
            // Token is passed through an askpass helper in the environment, never in argv.
            $askpass = $parent.DIRECTORY_SEPARATOR.'askpass-'.bin2hex(random_bytes(4)).'.sh';
            file_put_contents($askpass, "#!/bin/sh\ncase \"\$1\" in\n  Username*) echo \"\${CP_GIT_USER:-oauth2}\" ;;\n  *) echo \"\$CP_GIT_TOKEN\" ;;\nesac\n");
            @chmod($askpass, 0700);
            $env['GIT_ASKPASS'] = $askpass;
            $env['CP_GIT_TOKEN'] = $token;
            $env['CP_GIT_USER'] = match ($project->deployment_method) {
                'github' => 'x-access-token',
                default => 'oauth2',
            };
        }

        $args = ['git', 'clone', '--depth', '1', '--no-tags', '--single-branch'];
        if ($branch !== '') {
            $args[] = '--branch';
            $args[] = $branch;
        }
        $args[] = '--';
        $args[] = $url;
        $args[] = $workspace;

        $process = new Process($args, $parent, $env, null, (float) config('panel.git_timeout', 300));
        $process->run();
        if (isset($askpass)) {
            @unlink($askpass);
        }
        if (! $process->isSuccessful()) {
            $error = trim($process->getErrorOutput()) ?: trim($process->getOutput());
            $error = preg_replace('/\/\/[^@\s]+@/', '//***@', $error) ?? $error;
            Log::warning('Git clone failed', ['project' => $project->id, 'error' => $error]);
            throw new OperationException('Git clone failed: '.substr($error, 0, 1000));
        }
    }

    /** @return array{0: string|null, 1: string|null} */
    protected function gitMeta(string $workspace): array
    {
        $sha = new Process(['git', '-C', $workspace, 'rev-parse', 'HEAD'], null, null, null, 15);
        $sha->run();
        $message = new Process(['git', '-C', $workspace, 'log', '-1', '--pretty=%s'], null, null, null, 15);
        $message->run();

        return [
            $sha->isSuccessful() ? trim($sha->getOutput()) : null,
            $message->isSuccessful() ? mb_substr(trim($message->getOutput()), 0, 250) : null,
        ];
    }

    public function extractZip(string $archivePath, string $destination): void
    {
        $zip = new ZipArchive();
        if ($zip->open($archivePath) !== true) {
            throw new OperationException('The source archive is not a valid ZIP file.');
        }

        try {
            $total = 0;
            $maxTotal = 4 * 1024 * 1024 * 1024;
            $maxEntries = 50000;
            if ($zip->numFiles > $maxEntries) {
                throw new OperationException('The archive contains too many files.');
            }
            for ($i = 0; $i < $zip->numFiles; $i++) {
                $stat = $zip->statIndex($i);
                if (! $stat) {
                    continue;
                }
                $name = str_replace('\\', '/', $stat['name']);
                if ($name === '' || str_starts_with($name, '/') || preg_match('#^[a-zA-Z]:/#', $name) || preg_match('#(^|/)\.\.(/|$)#', $name) || str_contains($name, "\0")) {
                    throw new OperationException('The archive contains an unsafe path.');
                }
                $opsys = 0;
                $attr = 0;
                if ($zip->getExternalAttributesIndex($i, $opsys, $attr) && $opsys === ZipArchive::OPSYS_UNIX) {
                    $mode = ($attr >> 16) & 0170000;
                    if ($mode === 0120000) {
                        throw new OperationException('Symbolic links are not allowed in uploaded archives.');
                    }
                }
                $total += (int) $stat['size'];
                if ($total > $maxTotal) {
                    throw new OperationException('The archive expands beyond the allowed size.');
                }
                $target = $destination.'/'.rtrim($name, '/');
                if (str_ends_with($name, '/')) {
                    File::ensureDirectoryExists($target, 0775, true);
                    continue;
                }
                File::ensureDirectoryExists(dirname($target), 0775, true);
                $stream = $zip->getStream($name);
                if ($stream === false) {
                    throw new OperationException("Unable to read archive entry [{$name}].");
                }
                $out = fopen($target, 'wb');
                if ($out === false) {
                    fclose($stream);
                    throw new OperationException("Unable to write extracted file [{$name}].");
                }
                stream_copy_to_stream($stream, $out);
                fclose($stream);
                fclose($out);
                $perms = $stat['external_fops'] ?? null;
                if (is_int($perms) && ($perms & 0111)) {
                    @chmod($target, 0755);
                }
            }
        } finally {
            $zip->close();
        }

        // Unwrap archives that contain a single top-level directory (common from GitHub ZIP downloads).
        $entries = array_values(array_diff(scandir($destination) ?: [], ['.', '..']));
        if (count($entries) === 1 && is_dir($destination.'/'.$entries[0]) && ! is_link($destination.'/'.$entries[0])) {
            $inner = $destination.'/'.$entries[0];
            foreach (array_diff(scandir($inner) ?: [], ['.', '..']) as $item) {
                @rename($inner.'/'.$item, $destination.'/'.$item);
            }
            @rmdir($inner);
        }
    }
}
