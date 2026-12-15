import crypto from 'node:crypto';
import path from 'node:path';
import tar from 'tar-stream';
import { Readable } from 'node:stream';
import type Docker from 'dockerode';
import type { DockerService } from './docker.js';
import { HttpError, NotFoundError, ValidationError, dockerErrorStatus, errorMessage } from './errors.js';

const MAX_EDIT_BYTES = 5 * 1024 * 1024;
const MAX_FILE_WRITE_BYTES = 100 * 1024 * 1024;
const INTERNAL_PREFIX = '.cloud-panel-tmp';
const VOLUME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type FileEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
  mode: string;
  modified_at: string | null;
  mime_type: string | null;
};

type TarEntry = { name: string; type: string; size: number; mode: number; mtime: Date | null; data: Buffer };

function normalizePath(input: string | null | undefined, allowRoot = true): string {
  const raw = (input || '').replace(/\\/g, '/').trim();
  if (raw.includes('\0')) throw new ValidationError('Invalid path');
  const withoutLeading = raw.replace(/^\/+/, '');
  const parts = withoutLeading.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new ValidationError('Path traversal is not allowed');
  if (parts.some((p) => p.startsWith(INTERNAL_PREFIX))) throw new ValidationError('Reserved path');
  const cleaned = parts.join('/');
  if (!allowRoot && cleaned === '') throw new ValidationError('A file or folder path is required');
  return cleaned;
}

function normalizeName(name: string): string {
  const cleaned = (name || '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('\0') || cleaned.startsWith(INTERNAL_PREFIX)) {
    throw new ValidationError('Invalid file name');
  }
  if (cleaned.length > 255) throw new ValidationError('File name is too long');
  return cleaned;
}

function joinPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function validateVolume(volume: string): void {
  if (!VOLUME_PATTERN.test(volume)) throw new ValidationError('Invalid volume name');
}

function modeString(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

function mimeFor(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.yml': 'text/yaml', '.yaml': 'text/yaml',
    '.js': 'text/javascript', '.ts': 'text/typescript', '.php': 'text/x-php', '.py': 'text/x-python', '.html': 'text/html',
    '.css': 'text/css', '.env': 'text/plain', '.properties': 'text/plain', '.toml': 'text/plain', '.conf': 'text/plain',
    '.sh': 'text/x-shellscript', '.zip': 'application/zip', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.jar': 'application/java-archive',
  };
  return map[ext] || 'application/octet-stream';
}

export class FileService {
  constructor(private readonly dockerService: DockerService) {}

  private get docker(): Docker {
    return this.dockerService.docker;
  }

  private async ensureHelperImage(): Promise<void> {
    const image = this.dockerService.config.helperImage;
    if (!(await this.dockerService.imageExists(image))) {
      await this.dockerService.pullImage(image);
    }
  }

  private async withHelper<T>(volume: string, fn: (container: Docker.Container, name: string) => Promise<T>, network: 'none' | 'bridge' = 'none'): Promise<T> {
    validateVolume(volume);
    await this.dockerService.ensureVolume(volume);
    await this.ensureHelperImage();
    const name = `cp-fs-${crypto.randomUUID().slice(0, 12)}`;
    let container: Docker.Container | null = null;
    try {
      container = await this.docker.createContainer({
        name,
        Image: this.dockerService.config.helperImage,
        Cmd: ['sleep', '600'],
        Entrypoint: [],
        HostConfig: {
          Binds: [`${volume}:/data`],
          NetworkMode: network,
          AutoRemove: false,
          Privileged: false,
          CapDrop: ['ALL'],
          CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID'],
          SecurityOpt: ['no-new-privileges:true'],
        },
        Labels: { 'cloud-panel.managed': 'true', 'cloud-panel.helper': 'files' },
      });
      await container.start();
      return await fn(container, name);
    } catch (error) {
      const status = dockerErrorStatus(error);
      if (status === 404) throw new NotFoundError('The requested file or folder was not found');
      throw error;
    } finally {
      if (container) {
        try {
          await container.remove({ force: true });
        } catch {
          // best-effort cleanup
        }
      }
    }
  }

  private async exec(containerName: string, script: string, args: string[] = [], env: Record<string, string> = {}) {
    // Pass untrusted values as positional parameters so they are never interpreted by the shell.
    return this.dockerService.exec(containerName, ['/bin/sh', '-c', script, 'cp-fs', ...args], { env, timeoutMs: 120_000 });
  }

  private async getArchive(container: Docker.Container, containerPath: string): Promise<TarEntry[]> {
    let stream: NodeJS.ReadableStream;
    try {
      stream = await container.getArchive({ path: containerPath });
    } catch (error) {
      if (dockerErrorStatus(error) === 404) throw new NotFoundError('The requested file or folder was not found');
      throw new HttpError(500, `Unable to read from volume: ${errorMessage(error)}`);
    }
    return new Promise((resolve, reject) => {
      const extract = tar.extract();
      const entries: TarEntry[] = [];
      let total = 0;
      const limit = MAX_FILE_WRITE_BYTES + 1024 * 1024;
      extract.on('entry', (header, entryStream, next) => {
        const chunks: Buffer[] = [];
        entryStream.on('data', (chunk: unknown) => {
          const buffer = Buffer.from(chunk as Uint8Array);
          total += buffer.length;
          if (total > limit) {
            entryStream.destroy(new Error('Archive is too large to read'));
            return;
          }
          chunks.push(buffer);
        });
        entryStream.on('end', () => {
          entries.push({
            name: header.name,
            type: header.type,
            size: header.size,
            mode: header.mode,
            mtime: header.mtime ?? null,
            data: Buffer.concat(chunks),
          });
          next();
        });
        entryStream.on('error', reject);
      });
      extract.on('finish', () => resolve(entries));
      extract.on('error', reject);
      stream.on('error', reject);
      stream.pipe(extract);
    });
  }

  private relativeEntryName(entryName: string, base: string): string {
    const clean = entryName.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const baseName = base.split('/').filter(Boolean).pop() || '';
    if (!baseName) return clean;
    if (clean === baseName || clean === `${baseName}/`) return '';
    if (clean.startsWith(`${baseName}/`)) return clean.slice(baseName.length + 1);
    return clean;
  }

  async list(volume: string, rawPath: string): Promise<FileEntry[]> {
    const rel = normalizePath(rawPath || '');
    return this.withHelper(volume, async (container) => {
      const entries = await this.getArchive(container, rel ? `/data/${rel}` : '/data');
      const seen = new Set<string>();
      const result: FileEntry[] = [];
      for (const entry of entries) {
        const relName = this.relativeEntryName(entry.name, rel);
        const parts = relName.split('/').filter(Boolean);
        if (parts.length !== 1) continue;
        const name = parts[0];
        if (!name || name === INTERNAL_PREFIX || seen.has(name)) continue;
        seen.add(name);
        const type = entry.type === 'directory' ? 'directory' : entry.type === 'symlink' ? 'symlink' : 'file';
        result.push({
          name,
          path: joinPath(rel, name),
          type,
          size: type === 'directory' ? 0 : entry.size,
          mode: modeString(entry.mode),
          modified_at: entry.mtime ? entry.mtime.toISOString() : null,
          mime_type: type === 'file' ? mimeFor(name) : null,
        });
      }
      return result.sort((a, b) => {
        if (a.type === 'directory' && b.type !== 'directory') return -1;
        if (a.type !== 'directory' && b.type === 'directory') return 1;
        return a.name.localeCompare(b.name);
      });
    });
  }

  async readFile(volume: string, rawPath: string, maxBytes = MAX_EDIT_BYTES): Promise<{ name: string; content: Buffer; mime: string; size: number }> {
    const rel = normalizePath(rawPath, false);
    return this.withHelper(volume, async (container) => {
      const entries = await this.getArchive(container, `/data/${rel}`);
      const fileEntry = entries.find((e) => e.type !== 'directory');
      if (!fileEntry) throw new ValidationError('The path is a directory, not a file');
      if (fileEntry.size > maxBytes) throw new HttpError(413, 'File is too large to open in the editor', 'file_too_large');
      return { name: path.posix.basename(rel), content: fileEntry.data, mime: mimeFor(rel), size: fileEntry.size };
    });
  }

  async writeFile(volume: string, rawPath: string, content: Buffer, mode = 0o644): Promise<{ path: string; size: number }> {
    if (content.length > MAX_FILE_WRITE_BYTES) throw new HttpError(413, 'File exceeds the maximum upload size', 'file_too_large');
    const rel = normalizePath(rawPath, false);
    const parent = path.posix.dirname(rel);
    const name = normalizeName(path.posix.basename(rel));
    return this.withHelper(volume, async (container, name2) => {
      const parentRel = parent === '.' ? '' : parent;
      if (parentRel) {
        const mk = await this.exec(name2, 'set -eu; mkdir -p -- "/data/$1"', [parentRel]);
        if (mk.exitCode !== 0) throw new HttpError(500, `Unable to create parent folder: ${mk.stderr}`);
      }
      const archive = await this.packSingleFile(name, content, mode);
      await container.putArchive(Readable.from(archive), { path: parentRel ? `/data/${parentRel}` : '/data' });
      return { path: rel, size: content.length };
    });
  }

  private packSingleFile(name: string, content: Buffer, mode: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const pack = tar.pack();
      const chunks: Buffer[] = [];
      pack.on('data', (chunk: unknown) => chunks.push(Buffer.from(chunk as Uint8Array)));
      pack.on('end', () => resolve(Buffer.concat(chunks)));
      pack.on('error', reject);
      pack.entry({ name, mode, size: content.length, mtime: new Date() }, content, (err) => {
        if (err) reject(err);
        pack.finalize();
      });
    });
  }

  async mkdir(volume: string, rawPath: string): Promise<void> {
    const rel = normalizePath(rawPath, false);
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(name, 'set -eu; mkdir -p -- "/data/$1"', [rel]);
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to create folder');
    });
  }

  async delete(volume: string, rawPath: string): Promise<void> {
    const rel = normalizePath(rawPath, false);
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(name, 'set -eu; rm -rf -- "/data/$1"', [rel]);
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to delete item');
    });
  }

  async move(volume: string, rawFrom: string, rawTo: string): Promise<void> {
    const from = normalizePath(rawFrom, false);
    const to = normalizePath(rawTo, false);
    if (to === from || to.startsWith(`${from}/`)) throw new ValidationError('Cannot move a folder into itself');
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(name, 'set -eu; target="/data/$2"; mkdir -p -- "$(dirname -- "$target")"; mv -- "/data/$1" "$target"', [from, to]);
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to move item');
    });
  }

  async chmod(volume: string, rawPath: string, mode: string): Promise<void> {
    const rel = normalizePath(rawPath, false);
    if (!/^[0-7]{3,4}$/.test(mode)) throw new ValidationError('Permissions must be an octal mode such as 644 or 0755');
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(name, 'set -eu; chmod "$1" -- "/data/$2"', [mode, rel]);
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to change permissions');
    });
  }

  private async ensureZipTools(containerName: string): Promise<void> {
    const res = await this.exec(
      containerName,
      'set -eu; if ! command -v zip >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then apk add --no-cache zip >/dev/null 2>&1 || { echo "zip/unzip is not available in the helper image; build the agent image or set AGENT_HELPER_IMAGE" >&2; exit 127; }; fi',
    );
    if (res.exitCode !== 0) throw new HttpError(500, res.stderr.trim() || 'Archive tools are unavailable');
  }

  async unzip(volume: string, rawArchive: string, rawDestination = ''): Promise<void> {
    const archive = normalizePath(rawArchive, false);
    const destination = normalizePath(rawDestination || '');
    await this.withHelper(
      volume,
      async (container, name) => {
        await this.ensureZipTools(name);
        const destArg = destination || '.';
        const res = await this.exec(name, 'set -eu; mkdir -p -- "/data/$2"; unzip -o -q "/data/$1" -d "/data/$2"', [archive, destArg]);
        if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to extract archive');
        void container;
      },
      'bridge',
    );
  }

  async extractUploadedZip(volume: string, zip: Buffer, rawDestination = ''): Promise<void> {
    const temp = `${INTERNAL_PREFIX}/upload-${crypto.randomUUID()}.zip`;
    const relParent = INTERNAL_PREFIX;
    const destination = normalizePath(rawDestination || '');
    await this.withHelper(
      volume,
      async (container, name) => {
        const mk = await this.exec(name, 'set -eu; mkdir -p -- "/data/$1"', [relParent]);
        if (mk.exitCode !== 0) throw new HttpError(500, mk.stderr.trim() || 'Unable to stage archive');
        const base = path.posix.basename(temp);
        await container.putArchive(Readable.from(await this.packSingleFile(base, zip, 0o644)), { path: `/data/${relParent}` });
        await this.ensureZipTools(name);
        const destArg = destination || '.';
        try {
          const res = await this.exec(name, 'set -eu; mkdir -p -- "/data/$2"; unzip -o -q "/data/$1" -d "/data/$2"', [temp, destArg]);
          if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to extract archive');
        } finally {
          await this.exec(name, 'rm -rf -- "/data/$1"', [INTERNAL_PREFIX]).catch(() => undefined);
        }
      },
      'bridge',
    );
  }

  async zip(volume: string, rawSource: string): Promise<{ filename: string; content: Buffer }> {
    const source = normalizePath(rawSource || '');
    return this.withHelper(
      volume,
      async (_c, name) => {
        await this.ensureZipTools(name);
        const displayName = source ? path.posix.basename(source) : 'volume';
        const script = 'set -eu; rm -f /tmp/cp-archive.zip; if [ -n "$1" ]; then cd /data && zip -qr /tmp/cp-archive.zip "$1"; else cd /data && zip -qr /tmp/cp-archive.zip . -x ".cloud-panel-tmp/*"; fi; base64 /tmp/cp-archive.zip; rm -f /tmp/cp-archive.zip';
        const res = await this.exec(name, script, [source]);
        if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to create archive');
        const b64 = res.stdout.replace(/\s+/g, '');
        return { filename: `${displayName}.zip`, content: Buffer.from(b64, 'base64') };
      },
      'bridge',
    );
  }
}
