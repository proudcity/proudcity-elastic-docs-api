# ProudCity Elastic Document API

## Dev

```
cd app
npm run dev
```

wp-config.php for mac, pointed at the authenticated route (see PCD269):
```
define('EP_HELPER_AUTH_HOST', 'http://host.docker.internal:8084/send-attachments-auth');
define('EP_HELPER_USER', '<API_AUTH_USER>');
define('EP_HELPER_PASS', '<API_AUTH_PASS>');
```

The unauthenticated `/send-attachments` route (driven by `EP_HELPER_HOST`) was
removed in PCD269 phase E.2. Every caller must use `/send-attachments-auth`
with Basic auth.

## Request rules

`/send-attachments-auth` requires Basic auth, then checks that `path`,
`indexedPath` and `post.ID` name the same document (PCD435):

```
path        = <index>/_doc/<id>?pipeline=<index>-attachment
indexedPath = <index>/_doc/<id>
post.ID     = <id>
```

Anything else gets a 400 and `Rejected path/indexedPath mismatch` in the log.
This matches what wp-proud-search-elastic sends by default. A site that sets
the `ep_documents_pipeline_id` filter to a different pipeline name would be
rejected, so it needs this check updated first. Per-tenant credentials are
still open on #435.

Only JSON bodies (`Content-Type: application/json`) are accepted, and `post.attachments`
must be a list of at most 50 strings; anything else gets a 400. Errors send
no body.

Logged attachment URLs show origin and path only; userinfo and query strings
are dropped (PCD436). Responses carry no `X-Powered-By` header (PCD439).

## Redis, health and probes

- The Redis client reconnects forever (0.5s steps, capped at 5s). If the client
  ends anyway, the process exits so Kubernetes restarts the pod.
- At most 20 sends can be waiting on Redis at once. Past that, requests get an
  immediate 503 and `Queue backlog full` is logged.
- `GET /healthz` is unauthenticated and only pings Redis (1s timeout). It
  returns 200 `ok` or 503 `redis unavailable` (no error text), and logs only
  state changes. Use it for both probes:
  readiness (`periodSeconds: 10`, `failureThreshold: 3`) and liveness
  (`periodSeconds: 30`, `failureThreshold: 10`, about 5 minutes of Redis down
  before a restart). Probes must be `httpGet`; the image has no shell for
  `exec`.
- The probes call `/healthz`, which older images lack. Roll back with
  `kubectl rollout undo`, not `set image`, so the probes revert with the image.

## Tests

```
cd app
npm ci
npm test
```

Node 26 is the shipped runtime (`engines.node` is `>=24`). The Docker build
runs `npm test` on Node 26 in its build stage, so a failing test means no image.

Offline `node:test` suite. Set `DOCSAPI_ONLINE_TESTS=1` (and optionally
`DOCSAPI_ONLINE_URL`) to also run the live GCS download check.

## Configuration

Optional environment variables:

- `ATTACHMENT_URL_PREFIXES`: comma-separated absolute URL prefixes that
  attachments may be fetched from. Each must end in `/` and include at least
  one path segment (a bare origin is rejected). Default
  `https://storage.googleapis.com/proudcity/`. Invalid entries are skipped
  with a warning; if none are valid the default is used. Redirects are
  re-validated on every hop (max 5).
- `MAX_JSON_BODY`: JSON body limit for `/send-attachments-auth`, a positive
  integer (bytes) or a number with `b`, `kb` or `mb`. Default `10mb`. An
  invalid value logs a warning and falls back to the default.

- `REDISPASSWORD`: password for docsapiredis. Optional: when unset or empty, no
  password is sent. Never logged.
- `REDIS`, `REDISPORT`, `REDIS_TIMEOUT_MS`: Redis host, port and the time a
  request waits on Redis before answering 503.

`SSL_KEY` / `SSL_CRT` are no longer read: the HTTPS listener was removed
(PCD438). TLS terminates outside the pod. CORS was removed too (#330); the only
callers are WordPress backends, server to server.

Private, loopback, link-local and cluster addresses are always blocked for
attachment downloads, including after DNS resolution. There is no dev override;
to test downloads locally, point `ATTACHMENT_URL_PREFIXES` at a public host.

## Image

Multi-stage (PCD464). The build stage is `node:26-trixie-slim`: it runs
`npm ci --omit=dev` and `npm test`. The runtime is
`gcr.io/distroless/nodejs26-debian13:nonroot` with `CMD ["app.js"]`. It has no
shell, npm, npx or apt packages, and ssh/ca-certificates are not installed.
App files are root-owned and read-only to the nonroot user. `kubectl exec ... sh`
and `npm` won't work in the pod; debug with `kubectl debug` (ephemeral
container) or `kubectl exec deploy/docsapi -- /nodejs/bin/node --version`.

## Deploy

Cloud Build is connected to GitHub and fires on push to any branch. It
builds and pushes `gcr.io/proudcity-1184/github.com/proudcity/proudcity-elastic-docs-api:$COMMIT_SHA`
(the bare 40-character commit SHA, no other tag). There's no cloudbuild
file in the repo, and nothing deploys automatically, even on `master`.

Pushing a work branch builds a testable image without touching production.
Deploy by digest, not by tag: a branch build and the later master push both
tag the same SHA, so `:<sha>` can resolve to different digests on different
nodes. Take the digest of the master build from `gcloud builds list`, put it in
the manifest and apply the manifest, so template changes (image and probes)
ship in one rollout:

```sh
kubectl apply -f proudcity-kubernetes/elasticsearch/node-deployment.yml
kubectl -n elasticsearch rollout status deploy/docsapi
```

Roll back with `kubectl -n elasticsearch rollout undo deploy/docsapi`, never
`set image`. The probes need `/healthz`, which older images lack, so reverting
only the image would leave pods unready and restarting.

Confirm the build succeeded first with:

```sh
gcloud builds list --project proudcity-1184 --limit 5 --format='table(id,status,substitutions.BRANCH_NAME,substitutions.COMMIT_SHA,results.images[0].digest)'
```

The checked-in manifest `proudcity-kubernetes/elasticsearch/node-deployment.yml`
pins whatever digest was last deployed; keep it up to date after a rollout so a
blind `kubectl apply` doesn't roll the deployment backward.
