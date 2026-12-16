import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import tar from 'tar-stream';
import { describe, expect, it } from 'vitest';
import type { DockerService } from '../src/docker.js';
import { FileService } from '../src/files.js';

function createFileService(result: { stdout?: string; stderr?: string; exitCode?: number }) {
  const commands: string[][] = [];
  const putArchives: Array<{ path: string }> = [];
  const container = {
    start: async () => undefined,
    remove: async () => undefined,
    putArchive: async (_stream: unknown, opts: { path: string }) => {
      putArchives.push(opts);
    },
  };
  const dockerService = {
    config: { helperImage: 'alpine:3.20' },
    docker: { createContainer: async () => container },
    ensureVolume: async () => undefined,
    imageExists: async () => true,
    pullImage: async () => undefined,
    exec: async (_name: string, cmd: string[]) => {
      commands.push(cmd);
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.exitCode ?? 0 };
    },
  } as unknown as DockerService;

  return { service: new FileService(dockerService), commands, putArchives };
}

describe('FileService.list', () => {
  it('lists a folder from directory metadata without streaming file contents', async () => {
    const stdout = [
      'regular file|12|644|1700000000|/data/index.html',
      'directory|4096|755|1700000000|/data/app',
      'directory|4096|755|1700000000|/data/data',
      'directory|4096|755|1700000000|/data/.cloud-panel-tmp',
      'symbolic link|10|777|1700000000|/data/current',
    ].join('\n');
    const { service, commands } = createFileService({ stdout });

    const entries = await service.list('cp-game-demo-data', '');

    expect(commands).toHaveLength(1);
    expect(commands[0].slice(0, 4)).toEqual(['/bin/sh', '-c', expect.stringContaining('stat -c'), 'cp-fs']);
    expect(commands[0].slice(-1)).toEqual(['']);
    expect(entries.map((entry) => [entry.name, entry.path, entry.type])).toEqual([
      ['app', 'app', 'directory'],
      ['data', 'data', 'directory'],
      ['current', 'current', 'symlink'],
      ['index.html', 'index.html', 'file'],
    ]);
    const index = entries.find((entry) => entry.name === 'index.html')!;
    expect(index).toMatchObject({ size: 12, mode: '0644', mime_type: 'text/html', modified_at: new Date(1700000000 * 1000).toISOString() });
    expect(entries.find((entry) => entry.name === 'app')).toMatchObject({ size: 0, mode: '0755', mime_type: null });
  });

  it('lists nested folders relative to the requested path', async () => {
    const stdout = [
      'directory|4096|755|1700000000|/data/world/region',
      'regular file|5|600|1700000000|/data/world/level.dat',
      'regular file|5|644|1700000000|/data/other.txt',
    ].join('\n');
    const { service, commands } = createFileService({ stdout });

    const entries = await service.list('cp-game-demo-data', '/world/');

    expect(commands[0].slice(-1)).toEqual(['world']);
    expect(entries.map((entry) => [entry.name, entry.path, entry.type])).toEqual([
      ['region', 'world/region', 'directory'],
      ['level.dat', 'world/level.dat', 'file'],
    ]);
  });

  it('keeps file names that contain the field separator and ignores unsafe entries', async () => {
    const stdout = [
      'regular file|3|644|0|/data/a|b.txt',
      'regular file|3|644|0|/data/nested/child.txt',
      'regular file|3|644|0|/etc/passwd',
    ].join('\n');
    const { service } = createFileService({ stdout });

    const entries = await service.list('cp-game-demo-data', '');

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'a|b.txt', path: 'a|b.txt', type: 'file', size: 3, modified_at: null });
  });

  it('returns an empty list for an empty volume', async () => {
    const { service } = createFileService({ stdout: '' });

    await expect(service.list('cp-game-demo-data', '')).resolves.toEqual([]);
  });

  it('reports a missing folder as a 404 instead of a server error', async () => {
    const { service } = createFileService({ stdout: '', stderr: 'Not a directory', exitCode: 44 });

    await expect(service.list('cp-game-demo-data', 'missing-folder')).rejects.toMatchObject({ status: 404 });
  });

  it('surfaces unexpected script failures with stderr details', async () => {
    const { service } = createFileService({ stdout: '', stderr: 'stat: permission denied', exitCode: 1 });

    await expect(service.list('cp-game-demo-data', '')).rejects.toMatchObject({
      status: 500,
      message: expect.stringContaining('stat: permission denied'),
    });
  });
});

async function createTarGz(entries: Array<{ name: string; type?: 'file' | 'symlink'; content?: string; linkname?: string }>): Promise<string> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    pack.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    pack.on('end', () => resolve(Buffer.concat(chunks)));
    pack.on('error', reject);
  });
  for (const e of entries) {
    if (e.type === 'symlink') {
      pack.entry({ name: e.name, type: 'symlink', linkname: e.linkname || '/etc/passwd' });
    } else {
      pack.entry({ name: e.name, type: 'file' }, e.content ?? '');
    }
  }
  pack.finalize();
  const gz = zlib.gzipSync(await done);
  const tmpFile = path.join(os.tmpdir(), `cp-sync-test-${Date.now()}-${Math.random().toString(16).slice(2)}.tar.gz`);
  await fs.writeFile(tmpFile, gz);
  return tmpFile;
}

describe('FileService.syncTarArchive', () => {
  it('streams a tar archive directly into /data without wiping by default', async () => {
    const tmpFile = await createTarGz([{ name: 'index.html', content: '<h1>hi</h1>' }]);
    try {
      const { service, commands, putArchives } = createFileService({});
      const res = await service.syncTarArchive('cp-proj-demo', tmpFile, false);
      expect(res).toEqual({ synced: true });
      expect(commands).toHaveLength(0);
      expect(putArchives).toEqual([{ path: '/data' }]);
    } finally {
      await fs.rm(tmpFile, { force: true });
    }
  });

  it('cleans /data while preserving internal prefix when clean=true', async () => {
    const tmpFile = await createTarGz([{ name: 'index.html', content: '<h1>hi</h1>' }]);
    try {
      const { service, commands, putArchives } = createFileService({});
      const res = await service.syncTarArchive('cp-proj-demo', tmpFile, true);
      expect(res).toEqual({ synced: true });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toEqual([
        '/bin/sh',
        '-c',
        expect.stringContaining('find /data -mindepth 1 -maxdepth 1'),
        'cp-fs',
        '.cloud-panel-tmp',
      ]);
      expect(putArchives).toEqual([{ path: '/data' }]);
    } finally {
      await fs.rm(tmpFile, { force: true });
    }
  });

  it('rejects tar archives containing symlinks or path traversal', async () => {
    const symlinkTar = await createTarGz([{ name: 'evil', type: 'symlink', linkname: '/etc/passwd' }]);
    const traversalTar = await createTarGz([{ name: '../escape.txt', content: 'x' }]);
    try {
      const { service } = createFileService({});
      await expect(service.syncTarArchive('cp-proj-demo', symlinkTar)).rejects.toMatchObject({ status: 422 });
      await expect(service.syncTarArchive('cp-proj-demo', traversalTar)).rejects.toMatchObject({ status: 422 });
    } finally {
      await fs.rm(symlinkTar, { force: true });
      await fs.rm(traversalTar, { force: true });
    }
  });
});
