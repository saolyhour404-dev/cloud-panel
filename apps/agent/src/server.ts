import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import { z, ZodError } from 'zod';
import { MAX_CLOCK_SKEW_SECONDS, bodyDigest, verifyDigest, verifyRequest } from './auth.js';
import { BackupService } from './backups.js';
import type { AgentConfig } from './config.js';
import { DockerService, IMAGE_PATTERN, NAME_PATTERN, type RunContainerSpec } from './docker.js';
import { HttpError, NotFoundError, ValidationError, errorMessage } from './errors.js';
import { FileService } from './files.js';
import { FirewallService } from './firewall.js';
import { MetricsCollector } from './metrics.js';
import { TerminalSession, type TerminalMode } from './terminal.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: Buffer;
      bodyDigest?: string;
      uploadPath?: string;
    }
  }
}

const startedAt = Date.now();

const portSchema = z.object({
  container: z.number().int().min(1).max(65535),
  host: z.number().int().min(1).max(65535).nullable().optional(),
  protocol: z.enum(['tcp', 'udp']).optional(),
});

const runContainerSchema = z.object({
  name: z.string().regex(NAME_PATTERN, 'Invalid container name'),
  image: z.string().regex(IMAGE_PATTERN, 'Invalid image reference'),
  env: z.record(z.string()).optional(),
  labels: z.record(z.string()).optional(),
  cmd: z.array(z.string().max(4000)).max(200).nullable().optional(),
  entrypoint: z.array(z.string().max(4000)).max(50).nullable().optional(),
  workingDir: z.string().max(1024).nullable().optional(),
  cpuLimit: z.number().min(0).max(256).nullable().optional(),
  memoryLimitMb: z.number().int().min(0).max(1_048_576).nullable().optional(),
  storageLimitMb: z.number().int().min(0).max(100_000_000).nullable().optional(),
  ports: z.array(portSchema).max(100).optional(),
  network: z
    .string()
    .refine((v) => !['host', 'default'].includes(v.toLowerCase()) && !v.toLowerCase().startsWith('container:'), 'Host/container network modes are not allowed')
    .nullable()
    .optional(),
  networkAliases: z.array(z.string().max(128)).max(50).optional(),
  restartPolicy: z.enum(['no', 'always', 'unless-stopped', 'on-failure']).optional(),
  healthcheck: z
    .object({
      test: z.array(z.string().max(1000)).min(1).max(20),
      intervalMs: z.number().int().min(1000).max(3_600_000).optional(),
      timeoutMs: z.number().int().min(500).max(600_000).optional(),
      retries: z.number().int().min(1).max(100).optional(),
      startPeriodMs: z.number().int().min(0).max(3_600_000).optional(),
    })
    .nullable()
    .optional(),
  volumes: z
    .array(
      z.object({
        name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
        target: z.string().regex(/^\/[a-zA-Z0-9_./-]*$/),
        readOnly: z.boolean().optional(),
      }),
    )
    .max(50)
    .optional(),
  tty: z.boolean().optional(),
  openStdin: z.boolean().optional(),
  readOnlyRootfs: z.boolean().optional(),
  user: z.string().max(128).nullable().optional(),
  registry: z
    .object({
      server: z.string().max(255).optional(),
      username: z.string().max(255),
      password: z.string().max(2048),
    })
    .nullable()
    .optional(),
});

function param(req: Request, key: string): string {
  const value = req.params[key];
  return Array.isArray(value) ? value[0] : String(value ?? '');
}

function parseJsonQuery<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as T;
  } catch {
    throw new ValidationError('Invalid encoded query metadata');
  }
}

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

export type AppDependencies = {
  config: AgentConfig;
  dockerService?: DockerService;
  metrics?: MetricsCollector;
  fileService?: FileService;
  backupService?: BackupService;
  firewallService?: FirewallService;
};

export function createApp(deps: AppDependencies) {
  const { config } = deps;
  const dockerService = deps.dockerService ?? new DockerService(config);
  const fileService = deps.fileService ?? new FileService(dockerService);
  const backupService = deps.backupService ?? new BackupService(dockerService);
  const firewallService = deps.firewallService ?? new FirewallService(dockerService);
  const metrics = deps.metrics ?? new MetricsCollector(config.hostRoot);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  const tmpDir = path.join(config.stateDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(path.join(config.stateDir, 'compose'), { recursive: true });

  // Reject obviously unauthenticated /v1 requests before any body parser or
  // upload temp file runs. The full HMAC is still verified by requireSignature
  // after the raw body digest is available.
  app.use((req, res, next) => {
    if (!req.path.startsWith('/v1')) {
      next();
      return;
    }
    const rawTimestamp = req.headers['x-agent-timestamp'];
    const rawSignature = req.headers['x-agent-signature'];
    const timestamp = Array.isArray(rawTimestamp) ? rawTimestamp[0] : rawTimestamp;
    const signature = Array.isArray(rawSignature) ? rawSignature[0] : rawSignature;
    if (!timestamp || !signature || !/^\d{9,12}$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature)) {
      res.status(401).json({ message: 'Missing signature headers', code: 'invalid_agent_signature' });
      return;
    }
    const skew = Math.abs(Math.floor(Date.now() / 1000) - Number.parseInt(timestamp, 10));
    if (skew > MAX_CLOCK_SKEW_SECONDS) {
      res.status(401).json({ message: 'Request timestamp outside allowed window', code: 'invalid_agent_signature' });
      return;
    }
    next();
  });

  // JSON body parsing with raw body capture for HMAC verification.
  // Keep non-/v1 routes capped at 2 MB to prevent pre-auth memory exhaustion.
  app.use(
    '/v1',
    express.json({
      limit: '150mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = Buffer.from(buf);
      },
    }),
  );

  app.get('/livez', (_req, res) => {
    res.json({ status: 'ok', service: 'cloud-panel-agent', version: config.version, uptime_seconds: Math.round((Date.now() - startedAt) / 1000) });
  });

  /** Stream an uploaded body to a temporary file while hashing it for request signing. */
  function rawUploadToFile(req: Request, res: Response, next: NextFunction): void {
    if (req.readableEnded || req.rawBody !== undefined) {
      next(new ValidationError('Raw binary upload must use application/octet-stream content type'));
      return;
    }
    const maxBytes = config.maxUploadMb * 1024 * 1024;
    const filename = path.join(tmpDir, `upload-${crypto.randomUUID()}.tar.gz`);
    const cleanup = () => {
      void fsp.rm(filename, { force: true }).catch(() => undefined);
    };
    const out = fs.createWriteStream(filename, { mode: 0o600 });
    const hash = crypto.createHash('sha256');
    let size = 0;
    let done = false;

    // Never leave uploaded temp files behind if the request is rejected,
    // aborted or the connection closes before the route finishes.
    res.once('close', cleanup);
    req.once('aborted', () => {
      if (done) return;
      done = true;
      out.destroy();
      cleanup();
    });

    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        req.unpipe(out);
        out.destroy();
        cleanup();
        next(new HttpError(413, `Upload exceeds the ${config.maxUploadMb} MB agent limit`, 'payload_too_large'));
        return;
      }
      hash.update(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      out.end(() => {
        req.uploadPath = filename;
        req.bodyDigest = hash.digest('hex');
        next();
      });
    });
    req.on('error', (error) => {
      if (done) return;
      done = true;
      out.destroy();
      cleanup();
      next(error);
    });
    out.on('error', (error) => {
      if (done) return;
      done = true;
      cleanup();
      next(error);
    });
    req.pipe(out);
  }

  function requireSignature(req: Request, res: Response, next: NextFunction): void {
    const raw = req.rawBody ?? (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    const digest = req.bodyDigest ?? bodyDigest(raw);
    const result = verifyDigest(config.token, req.headers, req.method, req.originalUrl, digest);
    if (!result.ok) {
      if (req.uploadPath) {
        void fsp.rm(req.uploadPath, { force: true }).catch(() => undefined);
      }
      res.status(401).json({ message: result.reason, code: 'invalid_agent_signature' });
      return;
    }
    next();
  }

  // ---- Build & compose uploads use raw octet-stream bodies with metadata in the signed query string ----
  app.post(
    '/v1/builds',
    rawUploadToFile,
    requireSignature,
    asyncRoute(async (req, res) => {
      const tag = String(req.query.tag || '');
      const dockerfile = req.query.dockerfile ? String(req.query.dockerfile) : null;
      const buildArgs = parseJsonQuery<Record<string, string>>(req.query.buildArgs, {});
      const labels = parseJsonQuery<Record<string, string>>(req.query.labels, {});
      const noCache = req.query.noCache === '1';
      const pull = req.query.pull === '1';
      const streamMode = req.query.stream === '1';
      if (dockerfile && (!/^[a-zA-Z0-9_./-]{1,200}$/.test(dockerfile) || dockerfile.includes('..'))) {
        throw new ValidationError('Invalid dockerfile path');
      }

      // Streaming mode sends newline-delimited JSON events while the image builds so
      // the panel can show live build logs instead of waiting for the final result.
      let pendingLines: string[] = [];
      let flushTimer: NodeJS.Timeout | null = null;
      const writeEvent = (payload: Record<string, unknown>) => {
        if (!res.writableEnded) res.write(`${JSON.stringify(payload)}\n`);
      };
      const flushLines = () => {
        if (!streamMode || res.writableEnded) return;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (pendingLines.length === 0) return;
        const lines = pendingLines;
        pendingLines = [];
        writeEvent({ type: 'log', line: lines.join('') });
      };
      const queueLine = (line: string) => {
        if (!streamMode) return;
        // Collapse noisy carriage-return progress spinner updates to the final segment.
        const cleaned = line.includes('\r') ? `${line.split('\r').pop() ?? ''}` : line;
        if (cleaned.trim() === '') return;
        pendingLines.push(cleaned);
        if (pendingLines.length >= 120) {
          flushLines();
        } else if (!flushTimer) {
          flushTimer = setTimeout(flushLines, 300);
        }
      };

      if (streamMode) {
        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
      }

      try {
        const result = await dockerService.buildImage({
          tag,
          tarPath: req.uploadPath as string,
          dockerfile,
          buildArgs,
          labels,
          noCache,
          pull,
          onLog: queueLine,
        });
        if (streamMode) {
          flushLines();
          writeEvent({ type: 'result', data: result });
          res.end();
        } else {
          res.json({ data: result });
        }
      } catch (error) {
        if (streamMode) {
          flushLines();
          const logs = (error as { logs?: string }).logs ?? '';
          writeEvent({ type: 'error', message: errorMessage(error), logs });
          res.end();
        } else {
          throw error;
        }
      } finally {
        if (flushTimer) clearTimeout(flushTimer);
        await fsp.rm(req.uploadPath as string, { force: true }).catch(() => undefined);
      }
    }),
  );

  app.post(
    '/v1/compose/up',
    rawUploadToFile,
    requireSignature,
    asyncRoute(async (req, res) => {
      const project = String(req.query.project || '');
      const meta = parseJsonQuery<{ composeFile?: string; override?: string; env?: Record<string, string> }>(req.query.meta, {});
      if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(project)) throw new ValidationError('Invalid compose project name');
      const composeFile = meta.composeFile || 'docker-compose.yml';
      if (!/^[a-zA-Z0-9_./-]{1,200}$/.test(composeFile) || composeFile.includes('..') || path.isAbsolute(composeFile)) {
        throw new ValidationError('Invalid compose file path');
      }
      const dir = path.join(config.stateDir, 'compose', `${project}-${crypto.randomUUID().slice(0, 8)}`);
      await fsp.mkdir(dir, { recursive: true });
      let succeeded = false;
      try {
        await fileService.assertSafeTarGz(req.uploadPath as string);
        const extract = await dockerService.spawnCommand('tar', ['-xzf', req.uploadPath as string, '-C', dir], { timeoutMs: 120_000 });
        if (extract.code !== 0) throw new ValidationError(`Unable to extract compose source: ${extract.stderr || extract.stdout}`);
        const result = await dockerService.composeUp(project, dir, composeFile, meta.override || 'services: {}', meta.env || {});
        succeeded = true;
        res.json({ data: { containers: result.containers, logs: result.logs, directory: dir, service: String(req.query.service || '') } });
      } finally {
        await fsp.rm(req.uploadPath as string, { force: true }).catch(() => undefined);
        if (!succeeded) {
          await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }),
  );

  // Raw file writes need their body parser to run before the global signature check.
  app.put(
    '/v1/volumes/:volume/files',
    express.raw({
      type: () => true,
      limit: '100mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = Buffer.from(buf);
      },
    }),
    requireSignature,
    asyncRoute(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new ValidationError('A raw file body is required');
      const result = await fileService.writeFile(param(req, 'volume'), String(req.query.path || ''), req.body);
      res.json({ data: result });
    }),
  );

  app.post(
    '/v1/volumes/:volume/sync-tar',
    rawUploadToFile,
    requireSignature,
    asyncRoute(async (req, res) => {
      const clean = req.query.clean === '1' || req.query.clean === 'true';
      try {
        const result = await fileService.syncTarArchive(param(req, 'volume'), req.uploadPath as string, clean);
        res.json({ data: result });
      } finally {
        if (req.uploadPath) {
          await fsp.rm(req.uploadPath, { force: true }).catch(() => undefined);
        }
      }
    }),
  );

  // Backup import streams raw octet-stream archives, so rawUploadToFile must run before requireSignature.
  app.post(
    '/v1/volumes/:volume/backup/import',
    rawUploadToFile,
    requireSignature,
    asyncRoute(async (req, res) => {
      const filename = String(req.query.filename || '');
      try {
        const result = await backupService.importVolume(param(req, 'volume'), req.uploadPath as string, filename);
        res.json({ data: { restored: true, bytes: result.bytes } });
      } finally {
        if (req.uploadPath) {
          await fsp.rm(req.uploadPath, { force: true }).catch(() => undefined);
        }
      }
    }),
  );

  // Every other /v1 route is signature protected.
  app.use('/v1', requireSignature);

  app.get(
    '/v1/system/disk',
    asyncRoute(async (_req, res) => {
      const usage = await dockerService.dockerDiskUsage();
      res.json({ data: usage });
    }),
  );

  app.post(
    '/v1/system/prune',
    asyncRoute(async (req, res) => {
      const all = Boolean(req.body?.all);
      const volumes = Boolean(req.body?.volumes);
      const result = await dockerService.pruneSystem(all, volumes);
      res.json({ data: result });
    }),
  );

  app.get(
    '/health',
    requireSignature,
    asyncRoute(async (_req, res) => {
      let docker: Awaited<ReturnType<DockerService['ping']>> | null = null;
      let dockerError: string | null = null;
      try {
        docker = await dockerService.ping();
      } catch (error) {
        dockerError = errorMessage(error);
      }
      res.json({
        data: {
          status: dockerError ? 'degraded' : 'ok',
          version: config.version,
          node_name: config.nodeName,
          uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
          docker_connected: !dockerError,
          docker_error: dockerError,
          docker,
        },
      });
    }),
  );

  app.get(
    '/metrics',
    requireSignature,
    asyncRoute(async (_req, res) => {
      const system = await metrics.collect();
      let containers: { running: number; total: number } = { running: 0, total: 0 };
      let dockerConnected = true;
      try {
        const list = await dockerService.listContainers(true);
        containers = { running: list.filter((c) => c.state === 'running').length, total: list.length };
      } catch {
        dockerConnected = false;
      }
      res.json({ data: { ...system, hostname: system.hostname || config.nodeName, containers_running: containers.running, containers_total: containers.total, docker_connected: dockerConnected } });
    }),
  );

  // ---- Host firewall (open/close published workload ports) ----
  const firewallPortsSchema = z.object({
    ports: z
      .array(
        z.object({
          port: z.number().int().min(1).max(65535),
          protocol: z.enum(['tcp', 'udp']).optional(),
        }),
      )
      .min(1)
      .max(200),
  });

  app.post(
    '/v1/firewall/allow',
    asyncRoute(async (req, res) => {
      const body = firewallPortsSchema.parse(req.body);
      res.json({ data: await firewallService.allow(body.ports) });
    }),
  );

  app.post(
    '/v1/firewall/revoke',
    asyncRoute(async (req, res) => {
      const body = firewallPortsSchema.parse(req.body);
      res.json({ data: await firewallService.revoke(body.ports) });
    }),
  );

  app.get(
    '/v1/firewall/status',
    asyncRoute(async (_req, res) => {
      res.json({ data: await firewallService.status() });
    }),
  );

  app.post(
    '/v1/firewall/rules',
    asyncRoute(async (req, res) => {
      const body = z
        .object({
          action: z.enum(['allow', 'deny']),
          port: z.number().int().min(1).max(65535),
          protocol: z.enum(['tcp', 'udp']).optional(),
          from: z.string().max(64).nullable().optional(),
        })
        .parse(req.body);
      res.json({ data: await firewallService.addRule(body) });
    }),
  );

  app.delete(
    '/v1/firewall/rules/:rule',
    asyncRoute(async (req, res) => {
      res.json({ data: await firewallService.deleteRule(param(req, 'rule')) });
    }),
  );

  app.get(
    '/v1/fail2ban/status',
    asyncRoute(async (_req, res) => {
      res.json({ data: await firewallService.fail2banStatus() });
    }),
  );

  app.post(
    '/v1/fail2ban/unban',
    asyncRoute(async (req, res) => {
      const body = z.object({ jail: z.string().min(1).max(64), ip: z.string().min(2).max(64) }).parse(req.body);
      res.json({ data: await firewallService.fail2banUnban(body.jail, body.ip) });
    }),
  );

  app.post(
    '/v1/fail2ban/action',
    asyncRoute(async (req, res) => {
      const body = z.object({ action: z.enum(['start', 'stop', 'restart']) }).parse(req.body);
      res.json({ data: await firewallService.fail2banAction(body.action) });
    }),
  );

  // ---- Containers ----
  app.get(
    '/v1/containers',
    asyncRoute(async (req, res) => {
      const all = req.query.all !== '0';
      res.json({ data: await dockerService.listContainers(all) });
    }),
  );

  app.post(
    '/v1/containers/run',
    asyncRoute(async (req, res) => {
      const spec = runContainerSchema.parse(req.body) as RunContainerSpec;
      const container = await dockerService.runContainer(spec);
      res.status(201).json({ data: container });
    }),
  );

  app.get(
    '/v1/traefik/certificates',
    asyncRoute(async (_req, res) => {
      res.json({ data: await dockerService.traefikCertificates() });
    }),
  );

  app.put(
    '/v1/traefik/dynamic/:key',
    asyncRoute(async (req, res) => {
      const key = param(req, 'key');
      const schema = z.object({
        yaml: z.string().max(262144).nullable().optional(),
        cert_pem: z.string().max(131072).nullable().optional(),
        key_pem: z.string().max(65536).nullable().optional(),
      });
      const body = schema.parse(req.body ?? {});
      const data = await dockerService.syncTraefikDynamicConfig({
        key,
        yaml: body.yaml ?? null,
        certPem: body.cert_pem ?? null,
        keyPem: body.key_pem ?? null,
      });
      res.json({ data });
    }),
  );

  app.delete(
    '/v1/traefik/dynamic/:key',
    asyncRoute(async (req, res) => {
      const key = param(req, 'key');
      const data = await dockerService.removeTraefikDynamicConfig(key);
      res.json({ data });
    }),
  );

  app.post(
    '/v1/images/pull',
    asyncRoute(async (req, res) => {
      const schema = z.object({
        image: z.string().regex(IMAGE_PATTERN),
        registry: z.object({ server: z.string().optional(), username: z.string(), password: z.string() }).nullable().optional(),
      });
      const body = schema.parse(req.body);
      const logs = await dockerService.pullImage(body.image, body.registry);
      res.json({ data: { image: body.image, image_id: logs } });
    }),
  );

  app.delete(
    '/v1/images',
    asyncRoute(async (req, res) => {
      const tag = String(req.query.tag || '');
      if (!IMAGE_PATTERN.test(tag)) throw new ValidationError('Invalid image tag');
      await dockerService.removeImage(tag, req.query.force === '1');
      res.json({ data: { removed: true } });
    }),
  );

  app.get(
    '/v1/containers/:name/status',
    asyncRoute(async (req, res) => {
      res.json({ data: await dockerService.status(param(req, 'name')) });
    }),
  );

  app.get(
    '/v1/containers/:name/logs',
    asyncRoute(async (req, res) => {
      const tail = Math.min(Math.max(Number.parseInt(String(req.query.tail || '200'), 10) || 200, 1), 5000);
      const timestamps = req.query.timestamps !== '0';
      res.json({ data: { logs: await dockerService.logs(param(req, 'name'), tail, timestamps) } });
    }),
  );

  app.get(
    '/v1/containers/:name/stats',
    asyncRoute(async (req, res) => {
      res.json({ data: await dockerService.stats(param(req, 'name')) });
    }),
  );

  app.post(
    '/v1/containers/:name/stdin',
    asyncRoute(async (req, res) => {
      const body = z.object({ input: z.string().min(1).max(8192) }).parse(req.body);
      await dockerService.sendStdin(param(req, 'name'), body.input);
      res.json({ data: { sent: true } });
    }),
  );

  app.post(
    '/v1/containers/:name/exec',
    asyncRoute(async (req, res) => {
      const schema = z.object({
        cmd: z.array(z.string().max(4000)).min(1).max(50),
        env: z.record(z.string().max(20000)).optional(),
        input_base64: z.string().max(400 * 1024 * 1024).optional(),
        timeout_ms: z.number().int().min(100).max(30 * 60 * 1000).optional(),
      });
      const body = schema.parse(req.body);
      const result = await dockerService.exec(param(req, 'name'), body.cmd, {
        env: body.env,
        input: body.input_base64 !== undefined ? Buffer.from(body.input_base64, 'base64') : undefined,
        timeoutMs: body.timeout_ms,
      });
      res.json({ data: { stdout: result.stdout, stderr: result.stderr, exit_code: result.exitCode } });
    }),
  );

  // This parameterised route must stay after all literal POST /containers/:name/* routes.
  app.post(
    '/v1/containers/:name/:action',
    asyncRoute(async (req, res) => {
      const name = param(req, 'name');
      const action = param(req, 'action');
      if (action === 'start') return res.json({ data: await dockerService.start(name) });
      if (action === 'stop') return res.json({ data: await dockerService.stop(name) });
      if (action === 'restart') return res.json({ data: await dockerService.restart(name) });
      if (action === 'kill') return res.json({ data: await dockerService.kill(name) });
      throw new NotFoundError('Unknown container action');
    }),
  );

  app.delete(
    '/v1/containers/:name',
    asyncRoute(async (req, res) => {
      await dockerService.remove(param(req, 'name'), req.query.force !== '0', req.query.volumes === '1');
      res.json({ data: { removed: true } });
    }),
  );

  // ---- Volumes & file manager ----
  app.delete(
    '/v1/volumes/:volume',
    asyncRoute(async (req, res) => {
      await dockerService.removeVolume(param(req, 'volume'), true);
      res.json({ data: { removed: true } });
    }),
  );

  app.get(
    '/v1/volumes/:volume/files',
    asyncRoute(async (req, res) => {
      res.json({ data: await fileService.list(param(req, 'volume'), String(req.query.path || '')) });
    }),
  );

  app.get(
    '/v1/volumes/:volume/files/content',
    asyncRoute(async (req, res) => {
      const file = await fileService.readFile(param(req, 'volume'), String(req.query.path || ''));
      res.setHeader('Content-Type', file.mime);
      res.setHeader('Content-Length', String(file.content.length));
      res.setHeader('X-File-Name', encodeURIComponent(file.name));
      res.send(file.content);
    }),
  );

  app.post(
    '/v1/volumes/:volume/files/mkdir',
    asyncRoute(async (req, res) => {
      const body = z.object({ path: z.string().min(1).max(1024) }).parse(req.body);
      await fileService.mkdir(param(req, 'volume'), body.path);
      res.json({ data: { created: true } });
    }),
  );

  app.post(
    '/v1/volumes/:volume/files/delete',
    asyncRoute(async (req, res) => {
      const body = z.object({ path: z.string().min(1).max(1024) }).parse(req.body);
      await fileService.delete(param(req, 'volume'), body.path);
      res.json({ data: { deleted: true } });
    }),
  );

  app.post(
    '/v1/volumes/:volume/files/move',
    asyncRoute(async (req, res) => {
      const body = z.object({ from: z.string().min(1).max(1024), to: z.string().min(1).max(1024) }).parse(req.body);
      await fileService.move(param(req, 'volume'), body.from, body.to);
      res.json({ data: { moved: true } });
    }),
  );

  app.post(
    '/v1/volumes/:volume/files/chmod',
    asyncRoute(async (req, res) => {
      const body = z.object({ path: z.string().min(1).max(1024), mode: z.string().regex(/^[0-7]{3,4}$/) }).parse(req.body);
      await fileService.chmod(param(req, 'volume'), body.path, body.mode);
      res.json({ data: { updated: true } });
    }),
  );

  app.post(
    '/v1/volumes/:volume/files/unzip',
    asyncRoute(async (req, res) => {
      const body = z.object({ archive: z.string().min(1).max(1024), destination: z.string().max(1024).optional() }).parse(req.body);
      await fileService.unzip(param(req, 'volume'), body.archive, body.destination || '');
      res.json({ data: { extracted: true } });
    }),
  );

  app.post(
    '/v1/volumes/:volume/files/zip-upload',
    asyncRoute(async (req, res) => {
      const body = z.object({ destination: z.string().max(1024).optional(), content_base64: z.string().max(140 * 1024 * 1024) }).parse(req.body);
      const zip = Buffer.from(body.content_base64, 'base64');
      await fileService.extractUploadedZip(param(req, 'volume'), zip, body.destination || '');
      res.json({ data: { extracted: true } });
    }),
  );

  app.get(
    '/v1/volumes/:volume/files/download',
    asyncRoute(async (req, res) => {
      const rawPath = String(req.query.path || '');
      const archive = await fileService.zip(param(req, 'volume'), rawPath);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${archive.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
      res.send(archive.content);
    }),
  );

  // ---- Backups (volume export stream; import is registered above before requireSignature) ----
  app.get(
    '/v1/volumes/:volume/backup/export',
    asyncRoute(async (req, res) => {
      await backupService.exportVolume(param(req, 'volume'), res);
    }),
  );

  app.post(
    '/v1/compose/down',
    asyncRoute(async (req, res) => {
      const body = z
        .object({
          project: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,40}$/, 'Invalid compose project name'),
          directory: z.string().min(1).max(1024),
          composeFile: z
            .string()
            .regex(/^[a-zA-Z0-9_./-]{1,200}$/, 'Invalid compose file path')
            .refine((v) => !v.includes('..') && !path.isAbsolute(v), 'Invalid compose file path'),
        })
        .parse(req.body);
      const base = path.resolve(path.join(config.stateDir, 'compose'));
      const dir = path.resolve(body.directory);
      if (!dir.startsWith(base + path.sep)) throw new ValidationError('Invalid compose directory');
      await dockerService.composeDown(body.project, dir, body.composeFile);
      await fsp.rm(dir, { recursive: true, force: true });
      res.json({ data: { stopped: true } });
    }),
  );

  app.use((_req, _res, next) => next(new NotFoundError('Agent endpoint not found')));

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof ZodError) {
      const errors = error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
      res.status(422).json({
        message: 'Request validation failed: ' + errors.map((e) => `${e.path || 'body'}: ${e.message}`).join('; '),
        code: 'validation_error',
        errors,
        details: errors,
      });
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({
        message: error.message,
        code: error.code,
        details: error.details,
        logs: (error as { logs?: string }).logs,
      });
      return;
    }
    console.error('[agent] unhandled error', error);
    res.status(500).json({ message: errorMessage(error), code: 'internal_error' });
  });

  return { app, dockerService, fileService, backupService, firewallService, metrics };
}

export function createAgentServer(deps: AppDependencies) {
  const services = createApp(deps);
  const server = http.createServer(services.app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  let activeSessions = 0;
  const maxSessions = 64;

  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    let name: string;
    try {
      url = new URL(req.url || '/', 'http://agent.local');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const match = url.pathname.match(/^\/v1\/containers\/([^/]+)\/terminal$/);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = verifyRequest(deps.config.token, req.headers, 'GET', `${url.pathname}${url.search}`);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    try {
      name = decodeURIComponent(match[1]);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!NAME_PATTERN.test(name)) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (activeSessions >= maxSessions) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const mode: TerminalMode = url.searchParams.get('mode') === 'console' ? 'console' : 'shell';
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeSessions += 1;
      ws.on('close', () => {
        activeSessions = Math.max(0, activeSessions - 1);
      });
      const session = new TerminalSession(ws, services.dockerService, deps.config, name, mode);
      void session.start();
    });
  });

  return { ...services, server, wss };
}
