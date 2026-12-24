"use strict";
const { performance } = require("node:perf_hooks");
const { createScope, runInScope, currentScope, traceparent } = require("./scope");

// Go's codes.Code names and grpc_status.go, indexed by status code.
const NAMES = [
  "OK", "Canceled", "Unknown", "InvalidArgument", "DeadlineExceeded", "NotFound", "AlreadyExists",
  "PermissionDenied", "ResourceExhausted", "FailedPrecondition", "Aborted", "OutOfRange",
  "Unimplemented", "Internal", "Unavailable", "DataLoss", "Unauthenticated",
];
const HTTP = [200, 499, 500, 400, 504, 404, 409, 403, 429, 412, 409, 400, 501, 500, 503, 500, 401];
const CANCELLED = 1;
const DEADLINE_EXCEEDED = 4;

const DEFAULT_SKIPPED = new Set([
  "/grpc.health.v1.Health/Check",
  "/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
  "/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo",
]);
const defaultSkip = (method) => DEFAULT_SKIPPED.has(method);

const TRANSPORT_METADATA = new Set([
  ":authority", "content-type", "te", "accept-encoding", "grpc-accept-encoding",
  "grpc-timeout", "traceparent",
]);

const asObject = (message) => (typeof message?.toObject === "function" ? message.toObject() : message);

function requestCode(message) {
  const code = message?.request_code ?? message?.requestCode ?? message?.getRequestCode?.();
  return typeof code === "string" ? code : "";
}

function chunkSize(message) {
  const chunk = message?.chunk ?? message?.file_content ?? message?.fileContent ??
    message?.getChunk?.() ?? message?.getFileContent?.();
  return chunk?.byteLength ?? 0;
}

function metadataObject(metadata) {
  const values = {};
  for (const key of Object.keys(metadata.getMap())) {
    if (TRANSPORT_METADATA.has(key)) continue;
    const all = metadata.get(key);
    values[key] = all.length === 1 ? all[0] : all;
  }
  return Object.keys(values).length ? values : undefined;
}

function createGrpc(client) {
  const { options, safe } = client;
  const { capture } = options;

  function serverInterceptor(grpc, module) {
    return (method, call) => {
      const path = method.path;
      const streaming = method.requestStream || method.responseStream;
      const start = performance.now();
      const stats = { received: 0, sent: 0, chunks: 0, bytes: 0, request: undefined, response: undefined };
      let scope;
      let header;
      let metadata;
      let done = false;

      const infoOf = (md) => ({
        transport: "grpc",
        method: "gRPC",
        path,
        route: path,
        header: (name) => {
          const value = md.get(name.toLowerCase())[0];
          return value === undefined ? undefined : String(value);
        },
        metadata: md,
      });

      function begin(md) {
        const skipped = safe(() => (options.skipMethods ?? defaultSkip)(path)) ||
          (options.skip && safe(() => options.skip(infoOf(md))));
        if (skipped) return;
        metadata = md;
        header = infoOf(md).header;
        scope = createScope(header("traceparent"));
      }

      function record(code, details) {
        if (done || !scope || options.disabled) return;
        done = true;
        const name = method.path.slice(method.path.lastIndexOf("/") + 1);
        const rc = !streaming && !options.disableRequestCode ? safe(() => requestCode(stats.request), "") : "";
        const response = safe(() => asObject(stats.response));
        const failed = code !== 0 || scope.thrown !== null;
        const params = safe(() => {
          const result = {};
          if (stats.request !== undefined) result.body = asObject(stats.request);
          const md = metadataObject(metadata);
          if (md) result.metadata = md;
          if (streaming && (stats.received || stats.sent)) {
            result.stream = { messages_received: stats.received, messages_sent: stats.sent };
            if (stats.chunks) Object.assign(result.stream, { chunk_count: stats.chunks, total_bytes: stats.bytes });
          }
          return result;
        });
        const requestId = options.requestIdHeaders.map(header).find(Boolean);
        client.publish({
          module,
          handler: rc ? `${name}/${rc}` : name,
          method: "gRPC",
          path,
          route: path,
          transport: "grpc",
          request_code: rc,
          status_code: HTTP[code] ?? 500,
          grpc_code: NAMES[code] ?? `Code(${code})`,
          duration: performance.now() - start,
          request_params: params,
          response_body: failed ? undefined : response,
          error: failed ? {
            message: scope.message,
            cause: scope.cause || details,
            context: scope.context,
            response,
          } : undefined,
          request_id: requestId,
          client: capture.clientInfo
            ? safe(() => ({ ip: call.getPeer(), user_agent: header("user-agent") }))
            : undefined,
          scope,
        }, { ...infoOf(metadata), request: streaming ? undefined : stats.request }, { header, user: undefined });
      }

      // Handlers start inside next(), so it has to run in the request's scope.
      const inScope = (next) => (scope ? runInScope(scope, next) : next());

      return new grpc.ServerInterceptingCall(call, {
        start(next) {
          next({
            onReceiveMetadata(md, nextMetadata) {
              safe(() => begin(md));
              inScope(() => nextMetadata(md));
            },
            onReceiveMessage(message, nextMessage) {
              safe(() => {
                stats.received++;
                stats.request ??= message;
                const size = chunkSize(message);
                if (size) {
                  stats.chunks++;
                  stats.bytes += size;
                }
              });
              inScope(() => nextMessage(message));
            },
            onReceiveHalfClose(nextClose) {
              inScope(nextClose);
            },
            // Also runs after a normal finish, where the event is already recorded.
            onCancel() {
              safe(() => {
                const deadline = Number(call.getDeadline?.());
                record(deadline <= Date.now() ? DEADLINE_EXCEEDED : CANCELLED);
              });
            },
          });
        },
        sendMessage(message, next) {
          stats.sent++;
          stats.response ??= message;
          next(message);
        },
        sendStatus(status, next) {
          safe(() => record(status.code, status.details));
          next(status);
        },
      });
    };
  }

  function clientInterceptor(grpc) {
    return (callOptions, nextCall) => new grpc.InterceptingCall(nextCall(callOptions), {
      start(metadata, listener, next) {
        let outgoing = metadata;
        safe(() => {
          const scope = currentScope();
          if (!scope) return;
          outgoing = metadata.clone();
          outgoing.set("traceparent", traceparent(scope));
        });
        next(outgoing, listener);
      },
    });
  }

  return { grpcServerInterceptor: serverInterceptor, grpcClientInterceptor: clientInterceptor };
}

module.exports = { createGrpc, defaultSkip };
