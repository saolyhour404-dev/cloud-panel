import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import tar from 'tar-stream';
import { Readable } from 'node:stream';
import type Docker from 'dockerode';
import type { DockerService } from './docker.js';
import { HttpError, NotFoundError, ValidationError, dockerErrorStatus, errorMessage } from './errors.js';

const MAX_EDIT_BYTES = 5 * 1024 * 1024;
const MAX_FILE_WRITE_BYTES = 100 * 1024 * 1024;
const INTERNAL_PREFIX = '.cloud-panel-tmp';
const VOLUME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * Shell helper snippet that verifies a relative path inside /data does not
 * traverse or resolve through any symlink outside /data.
 */
const CHECK_CONTAINED_SH = [
  'check_contained() {',
  '  _target="$1"',
  '  _probe="$_target"',
  '  while [ ! -e "$_probe" ] && [ "$_probe" != "/data" ] && [ "$_probe" != "/" ]; do',
  '    _probe="$(dirname -- "$_probe")"',
  '  done',
  '  _real="$(realpath -- "$_probe" 2>/dev/null || true)"',
  '  case "$_real" in',
  '    /data|/data/*) ;;',
  '    *) echo "Path escapes volume root" >&2; exit 43 ;;',
  '  esac',
  '  if [ -L "$_target" ]; then echo "Symlink target is not allowed" >&2; exit 43; fi',
  '}',
].join('\n');

/**
 * Lists immediate children of a directory inside the helper container using
 * only directory metadata. Exit code 44 means the folder does not exist (or is
 * a symlink, which must not be followed outside the volume).
 */
const LIST_SCRIPT = [
  'set -u',
  'rel="$1"',
  'if [ -n "$rel" ]; then dir="/data/$rel"; else dir="/data"; fi',
  'if [ -L "$dir" ] || [ ! -d "$dir" ]; then echo "Not a directory" >&2; exit 44; fi',
  'real="$(realpath -- "$dir" 2>/dev/null || true)"',
  'case "$real" in /data|/data/*) ;; *) echo "Not a directory" >&2; exit 44 ;; esac',
  'for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do',
  '  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi',
  '  stat -c "%F|%s|%a|%Y|%n" "$entry" || true',
  'done',
].join('\n');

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

  async list(volume: string, rawPath: string): Promise<FileEntry[]> {
    const rel = normalizePath(rawPath || '');
    return this.withHelper(volume, async (_container, name) => {
      // List one directory level with stat instead of Docker's getArchive: the
      // archive endpoint streams the whole subtree (world saves, libraries,
      // mods, ...), which is slow and fails on large game-server volumes.
      const res = await this.exec(name, LIST_SCRIPT, [rel]);
      if (res.exitCode === 44) throw new NotFoundError('The requested file or folder was not found');
      if (res.exitCode !== 0) {
        throw new HttpError(500, `Unable to list folder: ${res.stderr.trim() || `exit code ${res.exitCode}`}`);
      }

      const prefix = rel ? `/data/${rel}/` : '/data/';
      const seen = new Set<string>();
      const result: FileEntry[] = [];
      for (const line of res.stdout.split('\n')) {
        if (!line) continue;
        // Format: <type>|<size>|<octal mode>|<mtime epoch>|<full path> (the name may contain "|").
        const parts = line.split('|');
        if (parts.length < 5) continue;
        const [kind, sizeRaw, modeRaw, mtimeRaw] = parts;
        const fullPath = parts.slice(4).join('|');
        if (!fullPath.startsWith(prefix)) continue;
        const entryName = fullPath.slice(prefix.length);
        if (!entryName || entryName.includes('/') || entryName.startsWith(INTERNAL_PREFIX) || seen.has(entryName)) continue;
        seen.add(entryName);
        const type = kind === 'directory' ? 'directory' : kind === 'symbolic link' ? 'symlink' : 'file';
        const mode = Number.parseInt(modeRaw, 8);
        const mtime = Number.parseInt(mtimeRaw, 10);
        result.push({
          name: entryName,
          path: joinPath(rel, entryName),
          type,
          size: type === 'directory' ? 0 : Number.parseInt(sizeRaw, 10) || 0,
          mode: Number.isFinite(mode) ? modeString(mode) : '0000',
          modified_at: Number.isFinite(mtime) && mtime > 0 ? new Date(mtime * 1000).toISOString() : null,
          mime_type: type === 'file' ? mimeFor(entryName) : null,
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
    return this.withHelper(volume, async (container, name) => {
      const check = await this.exec(name, `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "/data/$1"`, [rel]);
      if (check.exitCode === 43) throw new ValidationError('Symlinks and paths outside the volume cannot be read');
      const entries = await this.getArchive(container, `/data/${rel}`);
      const fileEntry = entries.find((e) => e.type !== 'directory');
      if (!fileEntry) throw new ValidationError('The path is a directory, not a file');
      if (fileEntry.type === 'symlink' || fileEntry.type === 'link') throw new ValidationError('Symlinks cannot be opened in the editor');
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
      const check = await this.exec(
        name2,
        `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "/data/$1"\nif [ -n "$2" ]; then mkdir -p -- "/data/$2"; check_contained "/data/$2"; fi`,
        [rel, parentRel],
      );
      if (check.exitCode === 43) throw new ValidationError('Target path escapes the volume root');
      if (check.exitCode !== 0) throw new HttpError(500, `Unable to prepare parent folder: ${check.stderr}`);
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
      const res = await this.exec(name, `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "/data/$1"\nmkdir -p -- "/data/$1"`, [rel]);
      if (res.exitCode === 43) throw new ValidationError('Folder path escapes the volume root');
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to create folder');
    });
  }

  async delete(volume: string, rawPath: string): Promise<void> {
    const rel = normalizePath(rawPath, false);
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(
        name,
        `set -eu\n${CHECK_CONTAINED_SH}\nparent="$(dirname -- "/data/$1")"\ncheck_contained "$parent"\nrm -rf -- "/data/$1"`,
        [rel],
      );
      if (res.exitCode === 43) throw new ValidationError('Target path escapes the volume root');
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to delete item');
    });
  }

  async move(volume: string, rawFrom: string, rawTo: string): Promise<void> {
    const from = normalizePath(rawFrom, false);
    const to = normalizePath(rawTo, false);
    if (to === from || to.startsWith(`${from}/`)) throw new ValidationError('Cannot move a folder into itself');
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(
        name,
        `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "$(dirname -- "/data/$1")"\ncheck_contained "/data/$2"\ntarget="/data/$2"\nmkdir -p -- "$(dirname -- "$target")"\ncheck_contained "$(dirname -- "$target")"\nmv -- "/data/$1" "$target"`,
        [from, to],
      );
      if (res.exitCode === 43) throw new ValidationError('Move path escapes the volume root');
      if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to move item');
    });
  }

  async chmod(volume: string, rawPath: string, mode: string): Promise<void> {
    const rel = normalizePath(rawPath, false);
    if (!/^[0-7]{3,4}$/.test(mode)) throw new ValidationError('Permissions must be an octal mode such as 644 or 0755');
    await this.withHelper(volume, async (_c, name) => {
      const res = await this.exec(name, `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "/data/$2"\nchmod "$1" -- "/data/$2"`, [mode, rel]);
      if (res.exitCode === 43) throw new ValidationError('Target path escapes the volume root');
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

  private async assertSafeZipInHelper(containerName: string, relArchive: string): Promise<void> {
    const inspect = await this.exec(
      containerName,
      'set -eu; unzip -Z "/data/$1" | awk \'/^[a-z-]{10}/ { if (substr($1,1,1)=="l") { print "SYMLINK"; exit 45 } }\'; unzip -Z1 "/data/$1"',
      [relArchive],
    );
    if (inspect.exitCode === 45) throw new ValidationError('Symbolic links are not allowed in ZIP archives');
    if (inspect.exitCode !== 0) throw new ValidationError(inspect.stderr.trim() || 'Unable to inspect ZIP archive');
    for (const rawLine of inspect.stdout.split('\n')) {
      const entry = rawLine.replace(/\\/g, '/').trim();
      if (!entry) continue;
      if (entry.startsWith('/') || /^[a-zA-Z]:\//.test(entry) || /(^|\/)\.\.(\/|$)/.test(entry)) {
        throw new ValidationError('The ZIP archive contains an unsafe path');
      }
    }
  }

  async unzip(volume: string, rawArchive: string, rawDestination = ''): Promise<void> {
    const archive = normalizePath(rawArchive, false);
    const destination = normalizePath(rawDestination || '');
    await this.withHelper(
      volume,
      async (container, name) => {
        await this.ensureZipTools(name);
        const destArg = destination || '.';
        const check = await this.exec(name, `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "/data/$1"\ncheck_contained "/data/$2"`, [archive, destArg]);
        if (check.exitCode === 43) throw new ValidationError('Archive path escapes the volume root');
        await this.assertSafeZipInHelper(name, archive);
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
          const check = await this.exec(name, `set -eu\n${CHECK_CONTAINED_SH}\ncheck_contained "/data/$1"`, [destArg]);
          if (check.exitCode === 43) throw new ValidationError('Destination path escapes the volume root');
          await this.assertSafeZipInHelper(name, temp);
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
        const script = [
          'set -eu',
          CHECK_CONTAINED_SH,
          'rm -f /tmp/cp-archive.zip',
          'if [ -n "$1" ]; then',
          '  check_contained "/data/$1"',
          '  cd /data && zip -qry /tmp/cp-archive.zip "./$1"',
          'else',
          '  cd /data && zip -qry /tmp/cp-archive.zip . -x ".cloud-panel-tmp/*"',
          'fi',
          'base64 /tmp/cp-archive.zip',
          'rm -f /tmp/cp-archive.zip',
        ].join('\n');
        const res = await this.exec(name, script, [source]);
        if (res.exitCode === 43) throw new ValidationError('Download path escapes the volume root');
        if (res.exitCode !== 0) throw new HttpError(422, res.stderr.trim() || 'Unable to create archive');
        const b64 = res.stdout.replace(/\s+/g, '');
        return { filename: `${displayName}.zip`, content: Buffer.from(b64, 'base64') };
      },
      'bridge',
    );
  }

  /**
   * Validate a gzipped tar archive in pure Node.js before extraction: rejects
   * symlinks, hardlinks, device nodes, absolute paths, and `..` traversal.
   */
  async assertSafeTarGz(tarPath: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const source = createReadStream(tarPath);
      const gunzip = zlib.createGunzip();
      const extract = tar.extract();
      let settled = false;
      let count = 0;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        source.destroy();
        gunzip.destroy();
        extract.destroy();
        reject(err);
      };
      extract.on('entry', (header, stream, next) => {
        count += 1;
        if (count > 50_000) {
          stream.resume();
          fail(new ValidationError('Archive contains too many entries'));
          return;
        }
        const entryType = header.type;
        if (entryType !== 'file' && entryType !== 'directory') {
          stream.resume();
          fail(new ValidationError(`Archive entry type "${entryType}" is not allowed`));
          return;
        }
        const normalized = String(header.name || '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized) || /(^|\/)\.\.(\/|$)/.test(normalized) || normalized.includes('\0')) {
          stream.resume();
          fail(new ValidationError('Archive contains an unsafe path'));
          return;
        }
        stream.resume();
        next();
      });
      extract.on('finish', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      source.on('error', (e) => fail(new ValidationError(`Unable to read archive: ${errorMessage(e)}`)));
      gunzip.on('error', () => fail(new ValidationError('Invalid gzip archive')));
      extract.on('error', () => fail(new ValidationError('Invalid tar archive')));
      source.pipe(gunzip).pipe(extract);
    });
  }

  /**
   * Extract a gzipped or plain tar archive directly into the volume root (/data).
   * Used to sync uploaded/deployed project source files into the Files tab so users
   * can immediately browse, edit, and redeploy them.
   */
  async syncTarArchive(volume: string, tarPath: string, clean = false): Promise<{ synced: boolean }> {
    await this.assertSafeTarGz(tarPath);
    return this.withHelper(volume, async (container, name) => {
      if (clean) {
        const rm = await this.exec(
          name,
          'set -eu; find /data -mindepth 1 -maxdepth 1 ! -name "$1" -exec rm -rf -- {} +',
          [INTERNAL_PREFIX],
        );
        if (rm.exitCode !== 0) {
          throw new HttpError(500, rm.stderr.trim() || 'Unable to clean volume before syncing files');
        }
      }
      await container.putArchive(createReadStream(tarPath), { path: '/data' });
      return { synced: true };
    });
  }
}
