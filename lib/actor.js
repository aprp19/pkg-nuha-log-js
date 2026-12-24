"use strict";
const { discard } = require("./payload");

const DEFAULTS = {
  priority: "jwt",
  disableJwt: false,
  tokenHeaders: ["authorization"],
  cookieNames: ["nuha_session", "session"],
  userIdClaims: ["userID", "sub", "id", "user_id", "iduser"],
  emailClaims: ["email"],
  nameClaims: ["name", "Name", "username"],
  uuidClaims: [],
  tenantClaims: [],
  tenantHeaders: ["tenant-hub-id", "x-tenant-hub-id", "x-tenant-id"],
  attributes: {},
};

// A plain object, or what a model object turns itself into; otherwise undefined.
function claimsOf(value) {
  if (!value || typeof value !== "object") return undefined;
  const data = typeof value.toJSON === "function" ? value.toJSON() : value;
  if (!data || typeof data !== "object") return undefined;
  const proto = Object.getPrototypeOf(data);
  return proto === Object.prototype || proto === null ? data : undefined;
}

function text(value) {
  if (typeof value === "string") return value || undefined;
  return ["number", "boolean", "bigint"].includes(typeof value) ? String(value) : undefined;
}

function wholeNumber(value) {
  const number = typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? number : undefined;
}

function tokenFromHeader(name, value) {
  if (typeof value !== "string") return "";
  const bearer = /^bearer\s+(.+)$/i.exec(value.trim());
  if (bearer) return bearer[1].trim();
  const bare = value.trim();
  return name.toLowerCase() === "authorization" || bare.includes(" ") ? "" : bare;
}

function cookie(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim().replace(/^"|"$/g, "");
  }
  return "";
}

// Decodes without verifying, for logging only.
function decodeJwt(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  return JSON.parse(Buffer.from(parts[1], "base64url").toString());
}

const prune = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));

function createActorResolver(config = {}) {
  const cfg = { ...DEFAULTS, ...prune(config) };
  const headerNames = (list = []) => list.map((name) => name.toLowerCase());

  function fromClaims(claims) {
    const actor = {};
    if (!claims) return actor;
    const first = (keys, read = text) => {
      for (const key of keys) {
        const value = read(claims[key]);
        if (value !== undefined) return value;
      }
      return undefined;
    };
    const attributes = {};
    for (const [name, source] of Object.entries(cfg.attributes)) {
      const value = first(source.claims ?? []);
      if (value !== undefined) attributes[name] = value;
    }
    return prune({
      user_id: first(cfg.userIdClaims, wholeNumber),
      user_email: first(cfg.emailClaims),
      user_uuid: first(cfg.uuidClaims),
      user_name: first(cfg.nameClaims),
      tenant_hub_id: first(cfg.tenantClaims),
      attributes: Object.keys(attributes).length ? attributes : undefined,
    });
  }

  function findToken(header) {
    for (const name of headerNames(cfg.tokenHeaders)) {
      const token = tokenFromHeader(name, header(name));
      if (token) return token;
    }
    for (const name of cfg.cookieNames) {
      const token = cookie(header("cookie"), name);
      if (token) return token;
    }
    return "";
  }

  function tokenActor(header) {
    if (cfg.disableJwt) return {};
    try {
      const token = findToken(header);
      if (!token) return {};
      const claims = (cfg.claimsParser ?? decodeJwt)(token);
      return discard(claims) ? {} : fromClaims(claimsOf(claims));
    } catch {
      return {};
    }
  }

  function userActor(user) {
    try {
      return fromClaims(claimsOf(user));
    } catch {
      return {};
    }
  }

  return function resolve({ header, user }) {
    const [strong, weak] = cfg.priority === "context"
      ? [userActor(user), tokenActor(header)]
      : [tokenActor(header), userActor(user)];
    const actor = { ...weak, ...strong };
    const attributes = { ...weak.attributes, ...strong.attributes };

    if (actor.tenant_hub_id === undefined) {
      for (const name of headerNames(cfg.tenantHeaders)) {
        const value = text(header(name));
        if (value) {
          actor.tenant_hub_id = value;
          break;
        }
      }
    }
    // Headers are set by clients, so they only fill what nothing else did.
    for (const [name, source] of Object.entries(cfg.attributes)) {
      for (const headerName of headerNames(source.headers)) {
        const value = text(header(headerName));
        if (attributes[name] === undefined && value) attributes[name] = value;
      }
    }
    if (Object.keys(attributes).length) actor.attributes = attributes;
    return actor;
  };
}

module.exports = { createActorResolver };
