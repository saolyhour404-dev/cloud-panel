export class HttpError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class DockerOperationError extends HttpError {
  logs: string;

  constructor(message: string, logs = '', status = 500, details?: unknown, code = 'docker_error') {
    super(status, message, code, details);
    this.name = 'DockerOperationError';
    this.logs = logs;
  }
}

/** Docker reports a busy public port in a few different phrasings depending on the engine version. */
export function isPortAllocationError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('port is already allocated') ||
    lower.includes('address already in use') ||
    lower.includes('ports are not available') ||
    lower.includes('failed to set up container networking')
  );
}

export class ValidationError extends HttpError {
  constructor(message: string, details?: unknown) {
    super(422, message, 'validation_error', details);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends HttpError {
  constructor(message: string) {
    super(404, message, 'not_found');
    this.name = 'NotFoundError';
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function dockerErrorStatus(error: unknown): number {
  const e = error as { statusCode?: number; status?: number };
  return e?.statusCode ?? e?.status ?? 500;
}
