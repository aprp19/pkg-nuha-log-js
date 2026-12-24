// Types for pkg-nuha-log-js. Request, response and gRPC objects come from the
// app's own libraries, so they are typed loosely to keep this file dependency-free.

export interface Source {
  environment?: string;
  /** "saas" or "onpremise" */
  deployment?: string;
  /** Which installation sent the event. */
  instanceId?: string;
  region?: string;
  version?: string;
  host?: string;
  attributes?: Record<string, string>;
}

export interface RequestInfo {
  transport: "http" | "grpc";
  method: string;
  path: string;
  route: string;
  header(name: string): string | undefined;
  /** The Express request (HTTP only). */
  req?: any;
  /** The message of a unary call (gRPC only). */
  request?: any;
  /** Incoming metadata (gRPC only). */
  metadata?: any;
}

export interface Capture {
  /** gRPC metadata. Default true. */
  metadata?: boolean;
  /** Default true. */
  requestBody?: boolean;
  /** true (default), false, or "errors" for failed requests only. */
  responseBody?: boolean | "errors";
  /** Caller IP and user agent. Default false. */
  clientInfo?: boolean;
  /** Default 64 KiB. */
  maxRequestBytes?: number;
  /** Largest body held in memory while capturing. Default 1 MiB. */
  maxCaptureBytes?: number;
  /** Top-level request body keys to drop. */
  omitBodyKeys?: string[];
}

export interface AttributeSource {
  claims?: string[];
  headers?: string[];
}

export interface ActorConfig {
  /** Which wins: the token (default) or the object your auth middleware stored. */
  priority?: "jwt" | "context";
  disableJwt?: boolean;
  tokenHeaders?: string[];
  cookieNames?: string[];
  claimsParser?(token: string): object | undefined;
  /** HTTP only. Default: req.user. */
  user?(req: any): unknown;
  userIdClaims?: string[];
  emailClaims?: string[];
  nameClaims?: string[];
  uuidClaims?: string[];
  tenantClaims?: string[];
  tenantHeaders?: string[];
  attributes?: Record<string, AttributeSource>;
}

export interface ErrorDetail {
  message?: string;
  cause?: string | Error;
  context?: Record<string, unknown>;
}

export interface Actor {
  user_id?: number;
  user_email?: string;
  user_uuid?: string;
  user_name?: string;
  tenant_hub_id?: string;
  attributes?: Record<string, string>;
}

export interface AccessLogEvent {
  service: string;
  module: string;
  handler?: string;
  method: string;
  path: string;
  route?: string;
  transport?: "http" | "grpc";
  request_code?: string;
  status_code: number;
  duration_ms?: number;
  duration_us?: number;
  request_params?: Record<string, unknown>;
  response_body?: unknown;
  actor?: Actor;
  error?: {
    type?: string;
    stack?: string;
    message?: string;
    cause?: string;
    context?: unknown;
    response?: unknown;
  };
  trace_id?: string;
  span_id?: string;
  parent_span_id?: string;
  source?: Record<string, unknown>;
  request_id?: string;
  client?: { ip?: string; user_agent?: string };
  request_bytes?: number;
  response_bytes?: number;
  grpc_code?: string;
  logs?: LogLine[];
  logs_dropped?: number;
  timestamp: string;
}

export interface ClientConfig {
  serviceName: string;
  ingestionUrl?: string;
  apiKey?: string;
  source?: Source;
  disabled?: boolean;
  skip?(info: RequestInfo): boolean;
  /** Replaces the default gRPC skip list (health and reflection). */
  skipMethods?(path: string): boolean;
  disableRequestCode?: boolean;
  redactKeys?: string[];
  redactMatch?(key: string): boolean;
  /** Default 64 KiB. */
  maxResponseBytes?: number;
  capture?: Capture;
  requestIdHeaders?: string[];
  tenantResolver?(info: RequestInfo): string | undefined;
  attributeResolver?(info: RequestInfo): Record<string, string | number | undefined> | undefined;
  actor?: ActorConfig;
  /** Replaces the HTTP POST to the ingestion service. */
  sender?(event: AccessLogEvent, signal: AbortSignal): Promise<void> | void;
  ingestPath?: string;
  ingestKeyHeader?: string;
  headers?: Record<string, string>;
  queueSize?: number;
  concurrency?: number;
  sendTimeoutMs?: number;
  maxRetries?: number;
  retryBackoffMs?: number;
  onError?(error: Error, event?: AccessLogEvent): void;
  /** Limits for the log lines kept per request. Default 100 lines and 32 KiB. */
  logs?: { maxLines?: number; maxBytes?: number };
}

export interface LogLine {
  time: string;
  level: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface Client {
  /** Add after body parsers and before the routers. */
  middleware(options?: { module?: string | ((req: any) => string) }): (req: any, res: any, next: (err?: any) => void) => void;
  /** Add after the routers and before other error handlers. */
  errorHandler(): (err: any, req: any, res: any, next: (err?: any) => void) => void;
  /** Inside a request. */
  setError(detail: ErrorDetail): void;
  /** Where async context may be lost, such as after an upload parser. */
  setError(res: any, detail: ErrorDetail): void;
  traceHeaders(res?: any): { traceparent?: string };
  /** Records each line this winston logger accepts while a request is handled. */
  captureLogger(logger: any): void;
  /** The same for one line from any other logger. */
  log(level: string, message: unknown, meta?: unknown): void;
  grpcServerInterceptor(grpc: any, module: string): any;
  grpcClientInterceptor(grpc: any): any;
  /** Sends what is queued, then stops. False if time ran out. */
  shutdown(timeoutMs?: number): Promise<boolean>;
}

export function createClient(config: ClientConfig): Client;
