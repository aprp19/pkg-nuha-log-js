"use strict";
const { performance } = require("node:perf_hooks");
const { createScope, runInScope } = require("./scope");
const { omitted, parseText } = require("./payload");

const MAX_STACK = 8 * 1024;
const OVER_LIMIT = "body exceeds capture limit";

// Counts every byte and keeps them only while they fit in max.
function createCollector(max) {
  let chunks = [];
  return {
    bytes: 0,
    retained: 0,
    over: false,
    add(chunk, encoding, keep = true) {
      if (!chunk || typeof chunk === "function") return;
      const data = typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
        : chunk;
      this.bytes += data.byteLength;
      if (!keep || this.over) return;
      if (this.bytes > max) {
        this.over = true;
        this.retained = 0;
        chunks = [];
        return;
      }
      chunks.push(Buffer.from(data)); // copy: the caller may reuse its buffer
      this.retained += data.byteLength;
    },
    text: () => Buffer.concat(chunks).toString(),
  };
}

const contentType = (res) => String(res.getHeader("content-type") ?? "").toLowerCase();
const isStream = (res) => contentType(res).startsWith("text/event-stream");

function isReadable(res) {
  const type = contentType(res);
  const encoding = String(res.getHeader("content-encoding") ?? "identity").toLowerCase();
  return encoding === "identity" && (type.includes("json") || type.startsWith("text/"));
}

function fileList(req) {
  const list = [];
  const add = (field, file) => {
    for (const item of [].concat(file ?? [])) {
      list.push({
        field: item.fieldname ?? field,
        name: item.originalname ?? item.name,
        size: item.size,
        mime_type: item.mimetype,
      });
    }
  };
  if (req.file) add(req.file.fieldname, req.file);
  if (Array.isArray(req.files)) add(undefined, req.files);
  else for (const [field, file] of Object.entries(req.files ?? {})) add(field, file);
  return list;
}

function requestBody(req, capture) {
  const body = req.body;
  if (body === undefined || body === null || body === "") return undefined;
  const type = String(req.headers["content-type"] ?? "");
  // Multipart lengths include files, which are not part of the body object.
  if (!type.startsWith("multipart/") && Number(req.headers["content-length"]) > capture.maxCaptureBytes) {
    return omitted(OVER_LIMIT);
  }
  if (Buffer.isBuffer(body)) return body.length ? omitted("binary body") : undefined;
  if (typeof body === "string") return parseText(body);
  if (typeof body !== "object") return body;
  let copy = body;
  if (!Array.isArray(body) && capture.omitBodyKeys.length) {
    copy = { ...body };
    for (const key of capture.omitBodyKeys) delete copy[key];
  }
  return Object.keys(copy).length ? copy : undefined;
}

function createHttp(client, { SCOPE, user }) {
  const { options, safe } = client;
  const { capture } = options;

  const headerOf = (req) => (name) => [].concat(req.headers[name.toLowerCase()] ?? [])[0];

  function infoOf(req) {
    return {
      transport: "http",
      method: req.method,
      path: (req.originalUrl ?? req.url).split("?")[0],
      route: req.route ? `${req.baseUrl}${req.route.path}` : "",
      header: headerOf(req),
      req,
    };
  }

  function moduleOf(module, req, path) {
    const chosen = typeof module === "function" ? safe(() => module(req)) : module;
    return chosen || path.split("/")[1] || "root";
  }

  function record(req, res, { module, scope, collector, start }) {
    if (isStream(res)) return;
    const info = infoOf(req);
    const status = res.statusCode;
    const readable = isReadable(res);
    let body;
    if (readable) body = collector.over ? omitted(OVER_LIMIT) : parseText(collector.text());

    const thrown = scope.thrown;
    const failed = status >= 400 || thrown !== null;
    const requestId = options.requestIdHeaders
      .map((name) => info.header(name) || res.getHeader(name))
      .find(Boolean);

    client.publish({
      module: moduleOf(module, req, info.path),
      handler: `${info.method} ${info.route || info.path}`,
      method: info.method,
      path: info.path,
      route: info.route,
      transport: "http",
      status_code: status,
      duration: performance.now() - start,
      request_params: safe(() => Object.fromEntries(Object.entries({
        query: req.query && Object.keys(req.query).length ? req.query : undefined,
        path_params: req.params && Object.keys(req.params).length ? { ...req.params } : undefined,
        body: requestBody(req, capture),
        files: fileList(req).length ? fileList(req) : undefined,
      }).filter(([, value]) => value !== undefined))),
      response_body: failed ? undefined : body,
      error: failed ? {
        message: scope.message,
        cause: scope.cause || thrown?.message,
        type: thrown?.name,
        stack: thrown && status >= 500 ? thrown.stack?.slice(0, MAX_STACK) : undefined,
        context: scope.context,
        response: body,
      } : undefined,
      request_id: requestId && String(requestId),
      request_bytes: Number(req.headers["content-length"]) || 0,
      response_bytes: collector.bytes,
      client: capture.clientInfo
        ? { ip: req.ip, user_agent: req.headers["user-agent"] }
        : undefined,
      scope,
    }, info, { header: info.header, user: safe(() => (user ? user(req) : req.user)) });
  }

  function middleware({ module } = {}) {
    return (req, res, next) => {
      let scope;
      try {
        if (options.skip && safe(() => options.skip(infoOf(req)))) return next();
        scope = createScope(req.headers.traceparent);
        res[SCOPE] = scope;
        if (!options.disabled) watch(req, res, module, scope);
      } catch (err) {
        client.report(err);
      }
      if (!scope) return next();
      return runInScope(scope, next);
    };
  }

  // Observes the response without changing what is sent.
  function watch(req, res, module, scope) {
    const start = performance.now();
    const collector = createCollector(capture.maxCaptureBytes);
    const collect = (chunk, encoding) => safe(() => collector.add(chunk, encoding, isReadable(res)));
    const { write, end } = res;
    let done = false;

    res.write = function (chunk, encoding, ...rest) {
      collect(chunk, encoding);
      return write.call(this, chunk, encoding, ...rest);
    };
    res.end = function (chunk, encoding, ...rest) {
      if (!done) {
        done = true;
        collect(chunk, encoding);
        safe(() => record(req, res, { module, scope, collector, start }));
      }
      return end.call(this, chunk, encoding, ...rest);
    };
  }

  function errorHandler() {
    return (err, req, res, next) => {
      safe(() => {
        const scope = res[SCOPE];
        if (scope) scope.thrown = err instanceof Error ? err : new Error(err?.message ?? String(err));
      });
      next(err);
    };
  }

  return { middleware, errorHandler };
}

module.exports = { createHttp, createCollector };
