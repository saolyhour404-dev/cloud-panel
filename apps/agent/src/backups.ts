import crypto from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import tar from 'tar-stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import type Docker from 'dockerode';
import type { DockerService } from './docker.js';
import { DockerOperationError, HttpError, ValidationError, errorMessage } from './errors.js';

const VOLUME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const STAGING_VOLUME = 'cp-panel-backup-staging';

/**
 * Volume backup export/import. Archives live in a dedicated staging volume
 * outside the workload volume and are streamed to/from the API, which owns the
 * durable backup store (local disk or S3-compatible object storage).
 */
export class BackupService {
  constructor(private readonly dockerService: DockerService) {}

  private get docker(): Docker {
    return this.dockerService.docker;
  }

  private validateVolume(volume: string): void {
    if (!VOLUME_PATTERN.test(volume)) throw new ValidationError('Invalid volume name');
  }

  private async ensureHelperImage(): Promise<void> {
    const image = this.dockerService.config.helperImage;
    if (!(await this.dockerService.imageExists(image))) await this.dockerService.pullImage(image);
  }

  private helperHostConfig(binds: string[]) {
    return {
      Binds: binds,
      NetworkMode: 'none',
      AutoRemove: false,
      Privileged: false,
      CapDrop: ['ALL'],
      CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
      SecurityOpt: ['no-new-privileges:true'],
    };
  }

  private async runOneShot(name: string, cmd: string[], binds: string[], timeoutMs = 30 * 60 * 1000): Promise<string> {
    await this.ensureHelperImage();
    let container: Docker.Container | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      container = await this.docker.createContainer({
        name,
        Image: this.dockerService.config.helperImage,
        Entrypoint: [],
        Cmd: cmd,
        HostConfig: this.helperHostConfig(binds),
        Labels: { 'cloud-panel.managed': 'true', 'cloud-panel.helper': 'backup' },
      });
      await container.start();
      const waitPromise = container.wait() as Promise<{ StatusCode?: number }>;
      void waitPromise.catch(() => undefined);
      const wait = await Promise.race([
        waitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DockerOperationError(`Backup helper timed out after ${Math.round(timeoutMs / 1000)}s`, '', 504)), timeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      const raw = (await container.logs({ stdout: true, stderr: true })) as unknown as Buffer;
      const logs = raw.toString('utf8').slice(-8000);
      if ((wait.StatusCode ?? 1) !== 0) {
        throw new DockerOperationError(`Backup helper exited with code ${wait.StatusCode}: ${logs}`, logs);
      }
      return logs;
    } finally {
      if (timer) clearTimeout(timer);
      if (container) {
        try {
          await container.remove({ force: true });
        } catch {
          // best effort cleanup
        }
      }
    }
  }

  private async withStagingHelper<T>(fn: (container: Docker.Container, name: string) => Promise<T>): Promise<T> {
    await this.ensureHelperImage();
    const name = `cp-bak-${crypto.randomUUID().slice(0, 12)}`;
    let container: Docker.Container | null = null;
    try {
      container = await this.docker.createContainer({
        name,
        Image: this.dockerService.config.helperImage,
        Entrypoint: [],
        Cmd: ['sleep', '600'],
        HostConfig: this.helperHostConfig([`${STAGING_VOLUME}:/backup`]),
        Labels: { 'cloud-panel.managed': 'true', 'cloud-panel.helper': 'backup' },
      });
      await container.start();
      return await fn(container, name);
    } finally {
      if (container) {
        try {
          await container.remove({ force: true });
        } catch {
          // best effort cleanup
        }
      }
    }
  }

  async exportVolume(volume: string, res: Response, options: { exclude?: string[] } = {}): Promise<void> {
    this.validateVolume(volume);
    await this.dockerService.ensureVolume(volume);
    await this.dockerService.ensureVolume(STAGING_VOLUME);
    const filename = `export-${crypto.randomUUID()}.tar.gz`;
    const helperName = `cp-exp-${crypto.randomUUID().slice(0, 12)}`;
    const excludes = (options.exclude || [])
      .filter((e) => /^[a-zA-Z0-9._*/-]+$/.test(e))
      .map((e) => `--exclude=${e}`);
    await this.runOneShot(
      helperName,
      ['tar', 'czf', `/backup/${filename}`, ...excludes, '-C', '/data', '.'],
      [`${volume}:/data:ro`, `${STAGING_VOLUME}:/backup`],
    );

    try {
      await this.withStagingHelper(async (container, stagingName) => {
        try {
          let archive: NodeJS.ReadableStream;
          try {
            archive = await container.getArchive({ path: `/backup/${filename}` });
          } catch (error) {
            throw new HttpError(500, `Unable to read staged backup archive: ${errorMessage(error)}`);
          }
          await new Promise<void>((resolve, reject) => {
            const extract = tar.extract();
            let found = false;
            let settled = false;
            const settle = (err?: unknown) => {
              if (settled) return;
              settled = true;
              if (err) reject(err);
              else resolve();
            };
            extract.on('entry', (header, stream, next) => {
              if (header.type === 'file' && !found) {
                found = true;
                let advanced = false;
                const advance = () => {
                  if (advanced) return;
                  advanced = true;
                  next();
                };
                res.status(200);
                res.setHeader('Content-Type', 'application/gzip');
                res.setHeader('Content-Length', String(header.size));
                res.setHeader('X-Backup-Filename', filename);
                stream.pipe(res);
                res.once('finish', () => {
                  advance();
                  settle();
                });
                res.once('close', () => {
                  if (!res.writableEnded) {
                    (archive as { destroy?: () => void }).destroy?.();
                    extract.destroy();
                  }
                  advance();
                  settle();
                });
                stream.on('error', (e) => {
                  advance();
                  settle(e);
                });
              } else {
                stream.resume();
                next();
              }
            });
            extract.on('finish', () => {
              if (!found) settle(new HttpError(500, 'Backup archive was empty'));
            });
            extract.on('error', settle);
            archive.on('error', settle);
            archive.pipe(extract);
          });
        } finally {
          try {
            await this.dockerService.exec(stagingName, ['rm', '-f', `/backup/${filename}`]);
          } catch {
            // cleanup handled by daily prune command
          }
        }
      });
    } catch (error) {
      if (!res.headersSent) throw error;
      res.end();
    }
  }

  async importVolume(volume: string, uploadPath: string, filename: string): Promise<{ bytes: number }> {
    this.validateVolume(volume);
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(filename)) throw new ValidationError('Invalid archive file name');
    const stat = await fs.stat(uploadPath);
    await this.dockerService.ensureVolume(volume);
    await this.dockerService.ensureVolume(STAGING_VOLUME);

    await this.withStagingHelper(async (container) => {
      // putArchive expects a tar containing the archive file, not the raw archive itself.
      // Stream directly to disk with explicit size so tar-stream never throws Size mismatch
      // or buffers the entire archive in RAM.
      const tarFile = path.join(path.dirname(uploadPath), `${filename}.wrapper.tar`);
      const pack = tar.pack();
      const entry = pack.entry({ name: filename, type: 'file', size: stat.size });
      const writePackPromise = pipeline(pack, createWriteStream(tarFile, { mode: 0o600 }));
      try {
        await pipeline(createReadStream(uploadPath), entry);
        pack.finalize();
        await writePackPromise;
        await container.putArchive(createReadStream(tarFile), { path: '/backup' });
      } finally {
        await fs.rm(tarFile, { force: true }).catch(() => undefined);
      }
    });

    const helperName = `cp-res-${crypto.randomUUID().slice(0, 12)}`;
    try {
      await this.runOneShot(
        helperName,
        [
          '/bin/sh',
          '-c',
          'set -eu; find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; tar xzf "/backup/$1" -C /data',
          'cp-restore',
          filename,
        ],
        [`${volume}:/data`, `${STAGING_VOLUME}:/backup:ro`],
      );
    } finally {
      await this.withStagingHelper(async (c, name) => {
        try {
          await this.dockerService.exec(name, ['rm', '-f', `/backup/${filename}`]);
        } catch {
          // ignore
        }
        void c;
      }).catch(() => undefined);
    }
    return { bytes: stat.size };
  }
}
