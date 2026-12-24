"use strict";
const { discard } = require("./payload");

const MAX_BACKOFF_MS = 30000;
const QUEUE_FULL = "accesslog: send queue full, event dropped";
const CLOSED = "accesslog: client is shut down, event dropped";

function permanent(err) {
  err.permanent = true;
  return err;
}

function httpSender({ ingestionUrl, ingestPath = "/api/logs", apiKey, ingestKeyHeader = "X-Ingest-Key", headers }) {
  const url = `${ingestionUrl.replace(/\/+$/, "")}/${ingestPath.replace(/^\/+/, "")}`;
  return async (event, signal) => {
    let body;
    try {
      body = JSON.stringify(event);
    } catch (err) {
      throw permanent(err);
    }
    const all = { "content-type": "application/json", ...headers };
    if (apiKey) all[ingestKeyHeader] = apiKey;
    const response = await fetch(url, { method: "POST", headers: all, body, signal });
    await response.arrayBuffer(); // drain so the connection can be reused
    if (response.status < 300) return;
    const err = new Error(`accesslog: ingest returned status ${response.status}`);
    const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
    throw retryable ? err : permanent(err);
  };
}

// A bounded queue drained by a fixed number of concurrent sends.
function createDelivery({
  send, queueSize = 1000, concurrency = 4, sendTimeoutMs = 5000,
  maxRetries = 3, retryBackoffMs = 500, onError,
}) {
  const queue = [];
  const wakers = new Set(); // cancel a retry delay
  const attempts = new Set(); // AbortControllers of running sends
  let active = 0;
  let closed = false;
  let dropped = 0;
  let onIdle;

  function report(err, event) {
    try {
      if (onError) return void discard(onError(err, event));
      // Dropped events arrive in bursts, so only a sample is logged.
      if (err.message === QUEUE_FULL && dropped++ % 1000 !== 0) return;
      console.error(`failed to send activity log: ${err.message} (${event?.service} ${event?.path})`);
    } catch {
      // the hook must not break delivery
    }
  }

  async function attempt(event) {
    const controller = new AbortController();
    attempts.add(controller);
    let timer;
    try {
      await new Promise((resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("accesslog: send aborted")));
        timer = setTimeout(() => controller.abort(), sendTimeoutMs);
        timer.unref();
        Promise.resolve().then(() => send(event, controller.signal)).then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      attempts.delete(controller);
    }
  }

  const delay = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); wakers.delete(done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref();
    wakers.add(done);
  });

  async function deliver(event) {
    let backoff = retryBackoffMs;
    for (let tries = 0; ; tries++) {
      try {
        return await attempt(event);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (error.permanent || tries >= maxRetries || closed) return report(error, event);
        await delay(backoff);
        if (closed) return report(error, event);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  function pump() {
    while (active < concurrency && queue.length > 0) {
      active++;
      deliver(queue.shift()).finally(() => {
        active--;
        pump();
        if (active === 0 && queue.length === 0) onIdle?.();
      });
    }
  }

  return {
    enqueue(event) {
      if (closed) return report(new Error(CLOSED), event);
      if (queue.length >= queueSize) return report(new Error(QUEUE_FULL), event);
      queue.push(event);
      pump();
    },
    // Resolves true when everything queued was handled within timeoutMs.
    shutdown(timeoutMs = 5000) {
      closed = true;
      for (const wake of [...wakers]) wake();
      if (active === 0 && queue.length === 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          onIdle = undefined;
          queue.length = 0;
          for (const controller of attempts) controller.abort();
          resolve(false);
        }, timeoutMs);
        onIdle = () => { clearTimeout(timer); resolve(true); };
      });
    },
  };
}

module.exports = { createDelivery, httpSender };
