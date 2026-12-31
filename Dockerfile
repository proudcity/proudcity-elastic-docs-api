# PCD464 (image CVEs). Why this is multi-stage and distroless:
#  - The build stage installs production deps and runs the test suite on the
#    exact Node we ship, so a failing test fails the build and no image is made.
#  - The runtime stage is distroless: no shell, no npm/npx/corepack, no apt.
#    npm's bundled tar/undici/brace-expansion were most of the High findings
#    on the old node:bookworm-slim image, and none of it was used at runtime.
#  - ssh and ca-certificates are no longer installed. The lockfile has no git
#    dependencies, and Node uses its own bundled Mozilla root store.
#  - Debug a running pod with `kubectl debug` (ephemeral container), not
#    `kubectl exec ... sh`.
# Earlier history: dependency refresh and Node base bump under pc-dev-issues#427.

# Base images are pinned by digest (tag kept for readability).
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

WORKDIR /app

# Install exactly what's in package-lock.json, instead of letting npm
# install resolve newer versions at build time.
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev

COPY app/ ./
RUN npm test && rm -rf test

FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661

ENV NODE_ENV="production"

# Files stay root-owned and read-only to the nonroot user.
WORKDIR /app
COPY --from=build /app ./

# The distroless entrypoint is node, so CMD is just the script. Exec form
# means node is PID 1 and receives SIGTERM directly; app.js handles it by
# closing the server and exiting (5s fallback). Kubernetes restarts crashed
# containers, and logs reach kubectl logs through stdout/stderr.
CMD ["app.js"]
