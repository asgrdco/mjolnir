# Image for the container fallback. computerd is the daemon
# @cloudflare/computer's ContainerBackend talks to. The tag tracks the
# @cloudflare/computer version in package.json.
#
# Node stays on the image for scripts the worker routes back to the
# container (a package.json script that is not `node` or a cached bin,
# or an exec forced onto the container). git, curl, jq, and python are
# here too, so a command that was routed here still has them.

FROM ghcr.io/cloudflare/computer-computerd-linux-x64:0.11.5 AS computerd

FROM debian:stable-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      fuse3 libfuse2t64 ca-certificates curl gnupg git jq python3 \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_26.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends nodejs \
 && npm install -g npm@12.2.3 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=computerd /usr/local/bin/computerd /usr/local/bin/computerd

ENV PORT=8080
ENV MOUNT_POINT=/workspace
ENV FUSE_MOUNT=auto
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/computerd"]
