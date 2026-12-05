# Monnett setup: Cloudflare and Google login

This tutorial tells you how to deploy this fork to Cloudflare and how to configure the Google login for the
`monnet.social` Workspace. It is the procedure that we used for the Monnett e2e reports.

This fork adds two things to the upstream service:

- **Google login.** All pages, except `/api/*` and `/auth/*`, need a Google sign-in with a verified `monnet.social`
  account, or a valid `ars1.` bearer token. The login is on only when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
  are set.
- **A runs page at `/`.** It shows the 50 newest runs (repo, branch, status, test counts, duration). Click a row to
  open the report.

`/api/*` does not change. CI publishes with the bearer token, as in upstream.

In this tutorial, `<worker-url>` is `https://allure-report-storage.<subdomain>.workers.dev`, where `<subdomain>` is the
workers.dev subdomain of the Cloudflare account.

## What you need

- A Cloudflare account. R2 asks for a payment method, also on the free plan.
- A Google account in the `monnet.social` Workspace. You do not need access to the company GCP projects: any
  Google Cloud project that you create is sufficient, and an OAuth client costs nothing.
- Node (see `.nvmrc`) and this repository. Run all commands from the repository root.

```bash
corepack enable
yarn install
```

If `corepack` is not installed (newer Node versions do not include it), use the Yarn release in the repository.
In all commands of this tutorial, write `node .yarn/releases/yarn-4.5.1.cjs` in place of `yarn`, for example
`node .yarn/releases/yarn-4.5.1.cjs wrangler whoami`.

## 1. Log in to Cloudflare

```bash
yarn wrangler login
yarn wrangler whoami
```

`whoami` must show your account.

## 2. Enable R2 and the workers.dev subdomain

Do these two steps in the Cloudflare dashboard (https://dash.cloudflare.com) before the first deploy:

1. **R2 Object Storage**: enable R2. If you see "Purchase R2" or "Add R2 subscription", add the payment method and
   confirm the $0 plan. If you do not do this step, `r2 bucket create` fails with
   `Please enable R2 through the Cloudflare Dashboard. [code: 10042]`.
2. **Workers & Pages → Subdomain**: select a workers.dev subdomain. This gives the Worker its public address.

## 3. Create the database and the bucket

```bash
yarn wrangler d1 create allure-report-storage
yarn wrangler r2 bucket create allure-report-storage
```

Write the `database_id` from the first command into `wrangler.toml`. The `database_id` is not a secret: only your
Cloudflare account and a Worker bound to the database can get access to it.

Apply the migrations. The upstream website guide does not include this step; if you do not do it, all database calls
fail:

```bash
yarn wrangler d1 migrations apply allure-report-storage --remote
```

## 4. Deploy and set the two base secrets

```bash
yarn wrangler deploy
```

Set `ACCESS_TOKEN` (the bootstrap token that makes `ars1.` tokens) and `SECRET` (the key that signs tokens and
login cookies) as Worker secrets. Do not put them in `[vars]` in `wrangler.toml`. Use random values, and do not show
them on the screen:

```bash
umask 077
openssl rand -hex 32 > /tmp/ars-access-token
openssl rand -hex 32 > /tmp/ars-secret
yarn wrangler secret put ACCESS_TOKEN < /tmp/ars-access-token
yarn wrangler secret put SECRET < /tmp/ars-secret
```

Keep the two values in a password manager or in sops, then delete the two files.

Make sure that the Worker answers:

```bash
curl <worker-url>/api/ping
# {"pong":true}
```

## 5. Configure the Google login

### 5.1 Create the Google Cloud project

1. Sign in with your `monnet.social` account at https://console.cloud.google.com/projectcreate.
2. Create a project, for example `reports`. Write down the project **ID** below the name. It can be different from
   the name, for example `reports-123456`.

If Google says that you cannot create a project, a Workspace administrator must create it for you or give you the
**Project Creator** role.

### 5.2 Configure the consent screen

1. Open https://console.cloud.google.com/auth/overview?project=<project-id> and click **Get started**.
2. App name: `Allure Reports`. Support email: your email.
3. Audience: **Internal**. Only accounts in the `monnet.social` Workspace can then sign in.
4. Finish.

You do not add scopes. The Worker asks only for `openid` and `email`, which need no declaration and no review. Keep
the **Data Access** page empty.

### 5.3 Create the OAuth client

1. Open https://console.cloud.google.com/auth/clients?project=<project-id> and click **Create client**.
2. Application type: **Web application**.
3. **Authorized redirect URIs**: add `<worker-url>/auth/callback`. It must be exactly the same, with `https` and
   without a slash at the end.
4. **Authorized JavaScript origins**: keep it empty. The sign-in occurs on the Worker, not in browser JavaScript.
5. Click **Create**, and copy the client ID and the client secret.

### 5.4 Give the client to the Worker

The allowed domain is a var in `wrangler.toml`, which this fork sets:

```toml
[vars]
GOOGLE_ALLOWED_DOMAIN = "monnet.social"
```

Set the client ID and the client secret as Worker secrets. Each command asks you to paste the value:

```bash
yarn wrangler secret put GOOGLE_CLIENT_ID
yarn wrangler secret put GOOGLE_CLIENT_SECRET
```

The login starts to operate when both secrets are set. You do not have to deploy again.

### 5.5 What the login checks

- The sign-in uses the OAuth code flow with PKCE and a signed, one-time `state` value.
- The Worker gets the ID token directly from Google and checks the issuer, the audience (the client ID), the expiry,
  `email_verified` and the `hd` (domain) claim. An account that is not in `monnet.social` gets "Access denied".
- The session cookie `ars_session` is signed with `SECRET`, is `HttpOnly`, `Secure` and `SameSite=Lax`, and is
  valid for 7 days.
- A browser request without a session goes to `/auth/login`. Other requests without a session get `401`.

### 5.6 Test the login

1. Open `<worker-url>/` in a private browser window. Google must ask you to sign in.
2. Sign in with your `monnet.social` account. You must come back to the runs page.
3. `<worker-url>/auth/whoami` shows your email. `<worker-url>/auth/logout` signs you out.
4. `curl <worker-url>/api/ping` must still return `{"pong":true}` without a login.

If Google shows `redirect_uri_mismatch`, the redirect URI in step 5.3 is not the same as `<worker-url>/auth/callback`.

## 6. Make a token for CI

Make one `ars1.` token for CI. If it leaks, you revoke only this token. The command writes the token to a private
file and does not show it:

```bash
umask 077
read -rs ACCESS_TOKEN   # paste the bootstrap ACCESS_TOKEN, then press Enter
curl -s -X POST <worker-url>/api/token -H "Authorization: Bearer $ACCESS_TOKEN" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])' > ~/.config/allure-ci-token
unset ACCESS_TOKEN
```

The token starts with `ars1.` and contains the Worker address. If the workers.dev subdomain changes, make a new
token.

In Bitbucket, add the token to the `monnett-local` repository: **Repository settings → Pipelines → Repository
variables**, name `ALLURE_SERVICE_ACCESS_TOKEN`, **Secured** ticked. You must be a repository admin to do this. If an
admin adds it for you, send the token through a password manager or a one-time secret link, not through Slack or
email.

The Allure 3 publisher calls only `/api/*`, so the Google login does not stop CI. The repository name is detected as
`monnett-local`.

## 7. Report retention (keep R2 in the free tier)

Workers and D1 on the Free plan do not charge you: when you go over a daily limit, requests fail for the rest of the
day. R2 charges you automatically above 10 GB stored or 1 million uploads a month. One e2e report is about 22 MB and
3,400 files.

This fork sets these retention vars in `wrangler.toml`:

```toml
REPORT_RETENTION_MAX_REPORTS_PER_BRANCH = "10"
REPORT_RETENTION_MAX_REPORT_AGE_DAYS = "30"
REPORT_RETENTION_STALE_BRANCH_DAYS = "14"
```

- At most 10 reports per branch, and no report older than 30 days. The newest report of each branch is always kept.
- A branch that has no new report for 14 days is deleted by the nightly cron (03:00 UTC). The main branch is never
  deleted. To keep other branches, set `REPORT_RETENTION_PROTECTED_BRANCHES`, for example `"main,develop"`.

Deploy again after you change a var (`yarn wrangler deploy`). Check the use against the free allowance on the
**R2 → Overview** page. In **Billing → Subscriptions**, make sure that Workers is on the Free plan.

## 8. Security notes

- Keep the public `r2.dev` URL of the bucket **disabled** (R2 → bucket → Settings). If it is enabled, the reports
  are public, and the login does not stop that.
- The `ars1.` tokens do not expire. A person who has one can read, publish and delete reports. To revoke one token,
  delete its row from the D1 `access_tokens` table. To revoke all tokens and all login sessions, rotate `SECRET`.
- The bootstrap `ACCESS_TOKEN` can make new tokens. Keep it only in a password manager or in sops.
- Sign-out clears only your browser. A session stays valid for up to 7 days. To stop all sessions, rotate `SECRET`,
  then make a new CI token.
- Do not apply Cloudflare browser challenges or Bot Fight Mode to `/api/*` (see [Cloudflare](cloudflare.md)).

## 9. Deploy a change

```bash
yarn test:unit
yarn wrangler deploy
```

Always deploy from this fork. A deploy from the upstream repository removes the Google login and the runs page, and
makes all reports public again.
