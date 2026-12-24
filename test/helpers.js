"use strict";
const http = require("node:http");

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
      });
    });
  });
}

// statuses are answered in order; after them every request gets 202.
async function fakeIngest(statuses = []) {
  const requests = [];
  const events = [];
  const server = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const event = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ url: req.url, headers: req.headers });
      const status = statuses.shift() ?? 202;
      if (status < 300) events.push(event);
      res.writeHead(status).end();
    });
  });
  return { ...server, requests, events };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, ms = 2000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

module.exports = { listen, fakeIngest, sleep, until };
