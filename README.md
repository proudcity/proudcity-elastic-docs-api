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

## Tests

```
cd app
npm ci
npm test
```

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

Private, loopback, link-local and cluster addresses are always blocked for
attachment downloads, including after DNS resolution. There is no dev override;
to test downloads locally, point `ATTACHMENT_URL_PREFIXES` at a public host.

## Deploy

Cloud Build is connected to GitHub and fires on push to any branch. It
builds and pushes `gcr.io/proudcity-1184/github.com/proudcity/proudcity-elastic-docs-api:$COMMIT_SHA`
(the bare 40-character commit SHA, no other tag). There's no cloudbuild
file in the repo, and nothing deploys automatically, even on `master`.

Pushing a work branch builds a testable image without touching production.
Deploy by digest, not by tag: a branch build and the later master push both
tag the same SHA, so `:<sha>` can resolve to different digests on different
nodes. Take the digest of the master build from `gcloud builds list` and roll
it out in the `elasticsearch` namespace:

```sh
kubectl -n elasticsearch set image deploy/docsapi docsapi=gcr.io/proudcity-1184/github.com/proudcity/proudcity-elastic-docs-api@sha256:<digest>
kubectl -n elasticsearch rollout status deploy/docsapi
```

Confirm the build succeeded first with:

```sh
gcloud builds list --project proudcity-1184 --limit 5 --format='table(id,status,substitutions.BRANCH_NAME,substitutions.COMMIT_SHA,results.images[0].digest)'
```

The checked-in manifest `proudcity-kubernetes/elasticsearch/node-deployment.yml`
pins whatever digest was last deployed; keep it up to date after a rollout so a
blind `kubectl apply` doesn't roll the deployment backward.
