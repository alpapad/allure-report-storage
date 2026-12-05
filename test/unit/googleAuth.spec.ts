import { afterEach, describe, expect, it, vi } from "vitest";

import type { GoogleAuthOptions, WorkerBindings } from "../../src/model.js";
import {
  OAUTH_COOKIE,
  SESSION_COOKIE,
  createSessionCookieValue,
  sanitizeNext,
  signPayload,
  validateIdToken,
  verifyPayload,
  verifySessionCookieValue,
} from "../../src/utils/googleAuth.js";
import worker from "../../src/worker.js";
import { MemoryD1Database, MemoryR2Bucket } from "./support/cloudflare.js";

const ACCESS_TOKEN = "test-bootstrap-token";
const SECRET = "test-signing-secret";
const ORIGIN = "https://reports.example.com";
const CLIENT_ID = "client-id.apps.googleusercontent.com";
const executionContext = { passThroughOnException() {}, waitUntil() {} } as unknown as ExecutionContext;

const createEnv = (extra: Partial<WorkerBindings> = {}): WorkerBindings => ({
  ACCESS_TOKEN,
  GOOGLE_ALLOWED_DOMAIN: "monnet.social",
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: "client-secret",
  REPORTS_BUCKET: new MemoryR2Bucket(),
  REPORTS_DB: new MemoryD1Database(),
  SECRET,
  ...extra,
});

const call = (env: WorkerBindings, path: string, init: RequestInit = {}): Promise<Response> =>
  worker.fetch(
    new Request(new URL(path, ORIGIN), { redirect: "manual", ...init }),
    env,
    executionContext,
  ) as Promise<Response>;

const cookieHeader = (name: string, value: string) => ({ cookie: `${name}=${value}` });

const setCookieValue = (response: Response, name: string): string | undefined =>
  response.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${name}=`))
    ?.split(";")[0]
    ?.slice(name.length + 1);

const jwt = (claims: Record<string, unknown>): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

const goodClaims = (overrides: Record<string, unknown> = {}) => ({
  aud: CLIENT_ID,
  email: "Alice@Monnet.Social",
  email_verified: true,
  exp: Math.floor(Date.now() / 1000) + 3600,
  hd: "monnet.social",
  iss: "https://accounts.google.com",
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("signed cookies", () => {
  it("round-trips a session", async () => {
    const value = await createSessionCookieValue("a@monnet.social", SECRET, 60);

    expect(await verifySessionCookieValue(value, SECRET)).toMatchObject({ email: "a@monnet.social" });
  });

  it("rejects tampered payloads, tampered signatures and other secrets", async () => {
    const value = await createSessionCookieValue("a@monnet.social", SECRET, 60);
    const [body, signature] = value.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ email: "evil@monnet.social", exp: 9_999_999_999 })).toString(
      "base64url",
    );

    expect(await verifySessionCookieValue(`${forged}.${signature}`, SECRET)).toBeNull();
    expect(await verifySessionCookieValue(`${body}.${signature.slice(0, -2)}AA`, SECRET)).toBeNull();
    expect(await verifySessionCookieValue(value, "another-secret")).toBeNull();
    expect(await verifySessionCookieValue("garbage", SECRET)).toBeNull();
    expect(await verifySessionCookieValue(undefined, SECRET)).toBeNull();
  });

  it("rejects expired values", async () => {
    const value = await signPayload({ email: "a@monnet.social", exp: 1000 }, SECRET);

    expect(await verifyPayload(value, SECRET, 999)).not.toBeNull();
    expect(await verifyPayload(value, SECRET, 1000)).toBeNull();
    expect(await verifySessionCookieValue(await createSessionCookieValue("a@b.c", SECRET, 10, 0), SECRET)).toBeNull();
  });
});

describe("sanitizeNext", () => {
  it.each(["/reports/tree?repo=a/b", "/abc123/index.html", "/"])("accepts %j", (value) => {
    expect(sanitizeNext(value)).toBe(value);
  });

  it.each([undefined, null, "", "reports", "//evil.com", "/\\evil.com", "https://evil.com", "/a\\b", "/a\nb"])(
    "falls back for %j",
    (value) => {
      expect(sanitizeNext(value)).toBe("/");
    },
  );
});

describe("validateIdToken", () => {
  const config: GoogleAuthOptions = {
    allowedDomain: "monnet.social",
    clientId: CLIENT_ID,
    clientSecret: "s",
    sessionTtlSeconds: 60,
  };

  it("accepts good claims case-insensitively", () => {
    expect(validateIdToken(jwt(goodClaims()), config)).toBe("Alice@Monnet.Social");
    expect(validateIdToken(jwt(goodClaims({ iss: "accounts.google.com" })), config)).not.toBeNull();
  });

  it.each([
    ["wrong hd", { hd: "other.com" }],
    ["missing hd", { hd: undefined }],
    ["wrong email domain", { email: "a@other.com" }],
    ["suffix-only email domain", { email: "a@evilmonnet.social" }],
    ["unverified email", { email_verified: false }],
    ["wrong aud", { aud: "other" }],
    ["wrong iss", { iss: "https://evil.com" }],
    ["expired", { exp: 1 }],
  ])("rejects %s", (_name, overrides) => {
    expect(validateIdToken(jwt(goodClaims(overrides)), config)).toBeNull();
  });

  it("does not require hd when no domain is configured", () => {
    expect(
      validateIdToken(jwt(goodClaims({ hd: undefined, email: "a@gmail.com" })), {
        ...config,
        allowedDomain: undefined,
      }),
    ).toBe("a@gmail.com");
  });
});

describe("guard", () => {
  const session = async () =>
    cookieHeader(SESSION_COOKIE, await createSessionCookieValue("a@monnet.social", SECRET, 60));

  it("redirects HTML GET requests to login and keeps the target", async () => {
    const response = await call(createEnv(), "/reports/tree?repo=a/b", { headers: { accept: "text/html,*/*" } });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent("/reports/tree?repo=a/b")}`);
  });

  it.each([
    ["GET", { accept: "application/json" }],
    ["GET", {}],
    ["POST", { accept: "text/html" }],
  ])("returns 401 JSON for %s %j", async (method, headers) => {
    const response = await call(createEnv(), "/assets/x.css", { headers, method });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("guards the runs dashboard and renders it for a session", async () => {
    const env = createEnv();
    const anonymous = await call(env, "/", { headers: { accept: "text/html" } });

    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent("/")}`);

    const signedIn = await call(env, "/", { headers: await session() });

    expect(signedIn.status).toBe(200);
    const html = await signedIn.text();

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Allure reports");
    expect(html).toContain("a@monnet.social");
  });

  it("lets a valid session through and rejects a tampered one", async () => {
    const env = createEnv();

    expect((await call(env, "/reports/tree", { headers: await session() })).status).toBe(400);
    expect((await call(env, "/auth/whoami", { headers: await session() })).status).toBe(200);
    expect((await call(env, "/reports/tree", { headers: cookieHeader(SESSION_COOKIE, "x.y") })).status).toBe(401);
  });

  it("lets a valid bearer token through and rejects an invalid one", async () => {
    const env = createEnv();
    const tokenResponse = await call(env, "/api/token", {
      headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
      method: "POST",
    });
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    expect((await call(env, "/reports/tree", { headers: { authorization: `Bearer ${access_token}` } })).status).toBe(
      400,
    );
    expect((await call(env, "/reports/tree", { headers: { authorization: "Bearer ars1.bogus" } })).status).toBe(401);
  });

  it("keeps /api/* and /auth/* behaviour: ping public, other API needs bearer", async () => {
    const env = createEnv();

    expect((await call(env, "/api/ping")).status).toBe(200);
    expect((await call(env, "/api/history")).status).toBe(401);
    expect((await call(env, "/auth/logout")).status).toBe(200);
    expect((await call(env, "/auth/login")).status).toBe(302);
  });

  it("stays public when Google auth is not configured", async () => {
    const env = createEnv({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined });

    expect((await call(env, "/reports/tree", { headers: { accept: "text/html" } })).status).toBe(400);
    expect((await call(env, "/auth/login")).status).toBe(404);
    expect((await call(env, "/auth/whoami")).status).toBe(401);
  });

  it("clears the session on logout", async () => {
    const response = await call(createEnv(), "/auth/logout");

    expect(response.headers.getSetCookie().join(";")).toMatch(/ars_session=;/);
  });
});

describe("login and callback", () => {
  const startLogin = async (env: WorkerBindings, next = "/reports/tree?repo=a") => {
    const response = await call(env, `/auth/login?next=${encodeURIComponent(next)}`);
    const location = new URL(response.headers.get("location") ?? "");
    const cookie = setCookieValue(response, OAUTH_COOKIE) as string;

    return { cookie, location, response };
  };

  it("redirects to Google with PKCE, hd and an HttpOnly state cookie", async () => {
    const { location, response } = await startLogin(createEnv());
    const params = location.searchParams;

    expect(response.status).toBe(302);
    expect(`${location.origin}${location.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(params.get("client_id")).toBe(CLIENT_ID);
    expect(params.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(params.get("scope")).toBe("openid email");
    expect(params.get("prompt")).toBe("select_account");
    expect(params.get("hd")).toBe("monnet.social");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("code_challenge")).toBeTruthy();
    expect(response.headers.getSetCookie().find((c) => c.startsWith(OAUTH_COOKIE))).toMatch(
      /HttpOnly.*Max-Age=600|Max-Age=600.*HttpOnly/i,
    );
  });

  it("creates a session on a valid callback and redirects to next", async () => {
    const env = createEnv();
    const { cookie, location } = await startLogin(env);
    const fetchMock = vi.fn(async () => Response.json({ id_token: jwt(goodClaims()) }));

    vi.stubGlobal("fetch", fetchMock);

    const response = await call(env, `/auth/callback?code=abc&state=${location.searchParams.get("state")}`, {
      headers: cookieHeader(OAUTH_COOKIE, cookie),
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const form = init.body as URLSearchParams;

    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(form.get("code")).toBe("abc");
    expect(form.get("client_secret")).toBe("client-secret");
    expect(form.get("code_verifier")).toBeTruthy();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/reports/tree?repo=a");

    const sessionCookie = response.headers.getSetCookie().find((c) => c.startsWith(SESSION_COOKIE)) ?? "";

    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/Secure/i);
    expect(sessionCookie).toMatch(/SameSite=Lax/i);
    expect(sessionCookie).toMatch(/Max-Age=604800/);
    expect(await verifySessionCookieValue(setCookieValue(response, SESSION_COOKIE), SECRET)).toMatchObject({
      email: "Alice@Monnet.Social",
    });
  });

  it.each([
    ["wrong hd", { hd: "other.com" }],
    ["unverified email", { email_verified: false }],
    ["wrong aud", { aud: "someone-else" }],
  ])("returns 403 and no session for %s", async (_name, overrides) => {
    const env = createEnv();
    const { cookie, location } = await startLogin(env);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id_token: jwt(goodClaims(overrides)) })),
    );

    const response = await call(env, `/auth/callback?code=abc&state=${location.searchParams.get("state")}`, {
      headers: cookieHeader(OAUTH_COOKIE, cookie),
    });

    expect(response.status).toBe(403);
    expect(setCookieValue(response, SESSION_COOKIE)).toBeUndefined();
  });

  it("returns 403 without calling Google on a bad state or missing cookie", async () => {
    const env = createEnv();
    const { cookie } = await startLogin(env);
    const fetchMock = vi.fn();

    vi.stubGlobal("fetch", fetchMock);

    const badState = await call(env, "/auth/callback?code=abc&state=nope", {
      headers: cookieHeader(OAUTH_COOKIE, cookie),
    });
    const noCookie = await call(env, "/auth/callback?code=abc&state=nope");

    expect(badState.status).toBe(403);
    expect(noCookie.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 403 when the token endpoint rejects the code", async () => {
    const env = createEnv();
    const { cookie, location } = await startLogin(env);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 400 })),
    );

    const response = await call(env, `/auth/callback?code=abc&state=${location.searchParams.get("state")}`, {
      headers: cookieHeader(OAUTH_COOKIE, cookie),
    });

    expect(response.status).toBe(403);
  });
});
