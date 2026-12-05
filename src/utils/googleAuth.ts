import type { GoogleAuthOptions } from "../model.js";

export const SESSION_COOKIE = "ars_session";
export const OAUTH_COOKIE = "ars_oauth";
export const OAUTH_COOKIE_TTL_SECONDS = 600;
export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_NEXT_PATH = "/";
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

export const base64UrlDecode = (value: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    return null;
  }

  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }

    return bytes;
  } catch {
    return null;
  }
};

const hmacKey = (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { hash: "SHA-256", name: "HMAC" }, false, [usage]);

/** Produces `<base64url(json payload)>.<base64url(hmac-sha256)>`. */
export const signPayload = async (payload: object, secret: string): Promise<string> => {
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(body)),
  );

  return `${body}.${base64UrlEncode(signature)}`;
};

/** Verifies the signature (constant time, via crypto.subtle.verify) and the `exp` claim (epoch seconds). */
export const verifyPayload = async <T extends { exp: number }>(
  value: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<T | null> => {
  const parts = value?.split(".");

  if (!parts || parts.length !== 2) {
    return null;
  }

  const signature = base64UrlDecode(parts[1] ?? "");
  const body = parts[0] ?? "";

  if (!signature || !body) {
    return null;
  }

  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    signature as Uint8Array<ArrayBuffer>,
    encoder.encode(body),
  );

  if (!valid) {
    return null;
  }

  const json = base64UrlDecode(body);

  try {
    const payload = json ? (JSON.parse(decoder.decode(json)) as T) : null;

    return payload && typeof payload.exp === "number" && payload.exp > nowSeconds ? payload : null;
  } catch {
    return null;
  }
};

export interface SessionPayload {
  email: string;
  exp: number;
}

export interface OAuthStatePayload {
  exp: number;
  next: string;
  state: string;
  verifier: string;
}

export const createSessionCookieValue = (email: string, secret: string, ttlSeconds: number, nowSeconds?: number) =>
  signPayload(
    { email, exp: (nowSeconds ?? Math.floor(Date.now() / 1000)) + ttlSeconds } satisfies SessionPayload,
    secret,
  );

export const verifySessionCookieValue = async (value: string | undefined, secret: string, nowSeconds?: number) => {
  const payload = await verifyPayload<SessionPayload>(value, secret, nowSeconds);

  return payload && typeof payload.email === "string" && payload.email ? payload : null;
};

/** Only same-site absolute paths are allowed; anything else falls back to the default. */
export const sanitizeNext = (value: string | null | undefined): string => {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.startsWith("/\\") ||
    [...value].some((char) => char.charCodeAt(0) < 0x20 || char === "\u007f" || char === "\\")
  ) {
    return DEFAULT_NEXT_PATH;
  }

  return value;
};

export const randomToken = (bytes = 32): string => base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));

export const createPkceChallenge = async (verifier: string): Promise<string> =>
  base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));

export const buildAuthorizationUrl = (input: {
  challenge: string;
  config: GoogleAuthOptions;
  redirectUri: string;
  state: string;
}): string => {
  const url = new URL(GOOGLE_AUTH_URL);

  url.searchParams.set("client_id", input.config.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "select_account");

  if (input.config.allowedDomain) {
    url.searchParams.set("hd", input.config.allowedDomain);
  }

  return url.toString();
};

interface IdTokenClaims {
  aud?: unknown;
  email?: unknown;
  email_verified?: unknown;
  exp?: unknown;
  hd?: unknown;
  iss?: unknown;
}

export const decodeJwtPayload = (jwt: string): IdTokenClaims | null => {
  const part = jwt.split(".")[1];
  const bytes = part ? base64UrlDecode(part) : null;

  try {
    const claims = bytes ? (JSON.parse(decoder.decode(bytes)) as unknown) : null;

    return claims && typeof claims === "object" ? (claims as IdTokenClaims) : null;
  } catch {
    return null;
  }
};

/**
 * The id_token is received directly from Google's token endpoint over TLS, so its signature is not re-verified;
 * the claims are still checked. Returns the email, or null when any check fails.
 */
export const validateIdToken = (
  idToken: string,
  config: GoogleAuthOptions,
  nowSeconds = Math.floor(Date.now() / 1000),
): string | null => {
  const claims = decodeJwtPayload(idToken);

  if (
    !claims ||
    (claims.iss !== "accounts.google.com" && claims.iss !== "https://accounts.google.com") ||
    claims.aud !== config.clientId ||
    typeof claims.exp !== "number" ||
    claims.exp <= nowSeconds ||
    claims.email_verified !== true ||
    typeof claims.email !== "string" ||
    !claims.email
  ) {
    return null;
  }

  if (config.allowedDomain) {
    const domain = config.allowedDomain.toLowerCase();

    if (
      typeof claims.hd !== "string" ||
      claims.hd.toLowerCase() !== domain ||
      !claims.email.toLowerCase().endsWith(`@${domain}`)
    ) {
      return null;
    }
  }

  return claims.email;
};

export const exchangeCodeForIdToken = async (input: {
  code: string;
  config: GoogleAuthOptions;
  redirectUri: string;
  verifier: string;
}): Promise<string | null> => {
  const response = await fetch(GOOGLE_TOKEN_URL, {
    body: new URLSearchParams({
      client_id: input.config.clientId,
      client_secret: input.config.clientSecret,
      code: input.code,
      code_verifier: input.verifier,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
    }),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  });

  if (!response.ok) {
    return null;
  }

  const body = (await response.json().catch(() => null)) as { id_token?: unknown } | null;

  return typeof body?.id_token === "string" ? body.id_token : null;
};

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export const renderAuthPage = (title: string, message: string, link?: { href: string; label: string }): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style='background:#f1f5f7ff;font-family:"JetBrainsMonoVF", ui-monospace, monospace;color:#010a18d4;'><p>${escapeHtml(message)}</p>${
    link ? `<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : ""
  }</body></html>`;
