"use strict";
const os = require("node:os");
const { createRedactor } = require("./redact");
const { limit, discard } = require("./payload");
const { createDelivery, httpSender } = require("./delivery");
const { createActorResolver } = require("./actor");
const { currentScope, traceparent, addError } = require("./scope");
const { createHttp } = require("./http");
const { createGrpc } = require("./grpc");
const { createLogCapture } = require("./logs");

const SCOPE = Symbol("accesslog.scope"); // res[SCOPE] holds the request's scope

const present = (value) =>
  value !== undefined && value !== null && value !== "" &&
  !(typeof value === "object" && Object.keys(value).length === 0);
const prune = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => present(value)));

function resolveSource(source = {}) {
  const { instanceId, ...rest } = source;
  const fields = prune({ ...rest, instance_id: instanceId });
  if (!present(fields)) return undefined;
  return { host: os.hostname(), ...fields };
}

function createClient(config = {}) {
  const maxResponseBytes = config.maxResponseBytes || 64 * 1024;
  const capture = {
    metadata: true, requestBody: true, responseBody: true, clientInfo: false,
    maxRequestBytes: maxResponseBytes, maxCaptureBytes: 1 << 20, omitBodyKeys: [],
    ...config.capture,
  };
  capture.maxCaptureBytes = Math.max(capture.maxCaptureBytes, capture.maxRequestBytes, maxResponseBytes);

  const redactor = createRedactor(config.redactKeys, config.redactMatch);
  const resolveActor = createActorResolver(config.actor);
  const source = resolveSource(config.source);
  const send = config.sender ?? (config.ingestionUrl ? httpSender(config) : undefined);
  const delivery = send && createDelivery({ ...config, send });
  let warned = false;
  let warnedPromise = false;

  function report(err, event) {
    try {
      if (config.onError) return void discard(config.onError(err, event));
      console.error(`activity log: ${err?.message ?? err}`);
    } catch {
      // the hook must not break the request
    }
  }

  // Runs one step of building an event; a failure costs only that step.
  function safe(fn, fallback) {
    try {
      const result = fn();
      if (!discard(result)) return result;
      if (!warnedPromise) {
        warnedPromise = true;
        report(new Error("a hook returned a promise; hooks must be synchronous"));
      }
      return fallback;
    } catch (err) {
      report(err);
      return fallback;
    }
  }

  const redact = (value) => redactor.value(value, capture.maxCaptureBytes);

  function requestParams(params) {
    if (!params) return undefined;
    const copy = { ...params };
    if (!capture.requestBody) delete copy.body;
    if (!capture.metadata) delete copy.metadata;
    const redacted = Object.fromEntries(Object.entries(copy).map(([key, value]) => [key, redact(value)]));
    if (redacted.body !== undefined) redacted.body = limit(redacted.body, capture.maxRequestBytes);
    return redacted;
  }

  const bounded = (value) => (value === undefined ? undefined : limit(redact(value), maxResponseBytes));

  function failure(error) {
    if (!error) return undefined;
    return prune({
      ...error,
      context: present(error.context) ? bounded(error.context) : undefined,
      response: capture.responseBody === false ? undefined : bounded(error.response),
    });
  }

  function actorOf(info, actorInput) {
    const actor = safe(() => resolveActor(actorInput), {});
    const tenant = config.tenantResolver && safe(() => config.tenantResolver(info));
    if (tenant) actor.tenant_hub_id = String(tenant);
    const extra = config.attributeResolver && safe(() => config.attributeResolver(info));
    for (const [name, value] of Object.entries(extra ?? {})) {
      if (present(value)) actor.attributes = { ...actor.attributes, [name]: String(value) };
    }
    return actor;
  }

  function build(draft, info, actorInput) {
    const { scope, duration, request_params, response_body, error, ...fields } = draft;
    const micro = duration < 1;
    return prune({
      service: config.serviceName,
      ...fields,
      request_bytes: fields.request_bytes || undefined,
      response_bytes: fields.response_bytes || undefined,
      duration_us: micro ? Math.round(duration * 1000) : undefined,
      duration_ms: micro ? undefined : Math.floor(duration),
      request_params: safe(() => requestParams(request_params)),
      response_body: capture.responseBody === true ? safe(() => bounded(response_body)) : undefined,
      error: safe(() => failure(error)),
      actor: actorOf(info, actorInput),
      trace_id: scope?.traceId,
      span_id: scope?.spanId,
      parent_span_id: scope?.parentSpanId,
      source,
      logs: scope?.logs.slice(), // a line logged later must not change a queued event
      logs_dropped: scope?.logsDropped || undefined,
      timestamp: new Date().toISOString(),
    });
  }

  const client = {
    options: {
      capture, maxResponseBytes,
      requestIdHeaders: (config.requestIdHeaders ?? ["x-request-id"]).map((name) => name.toLowerCase()),
      disabled: !!config.disabled,
      skip: config.skip,
      skipMethods: config.skipMethods,
      disableRequestCode: !!config.disableRequestCode,
    },
    report,
    safe,
    publish(draft, info, actorInput) {
      if (config.disabled) return;
      safe(() => {
        const event = build(draft, info, actorInput);
        if (delivery) return delivery.enqueue(event);
        if (!warned) {
          warned = true;
          console.warn("activity log ingestion URL not configured; events are discarded");
        }
      });
    },
    // setError(detail) inside a request, or setError(res, detail) from anywhere.
    setError(...args) {
      safe(() => {
        const [scope, detail] = args.length > 1 ? [args[0]?.[SCOPE], args[1]] : [currentScope(), args[0]];
        if (scope) addError(scope, detail);
      });
    },
    traceHeaders(res) {
      const scope = res?.[SCOPE] ?? currentScope();
      return scope ? { traceparent: traceparent(scope) } : {};
    },
    shutdown(timeoutMs = 5000) {
      return delivery ? delivery.shutdown(timeoutMs) : Promise.resolve(true);
    },
  };

  return Object.assign(client, createLogCapture({ ...config.logs, redact: redactor.value, safe }), createHttp(client, { SCOPE, user: config.actor?.user }), createGrpc(client));
}

module.exports = { createClient, SCOPE };
