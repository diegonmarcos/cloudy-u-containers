#!/bin/sh
# Builds the plugin bundle (run inside the image build stage and in CI): out/cloud-chat-ui.tar.gz and out/cloud-chat-ui/.
# $1 = what to build: all (default), server (needs go) or webapp (needs node).
set -eu
cd "$(dirname "$0")"
what=${1:-all}
if [ "$what" != webapp ]; then
  (cd server && go mod tidy && for a in amd64 arm64; do CGO_ENABLED=0 GOOS=linux GOARCH=$a go build -trimpath -ldflags='-s -w' -o dist/plugin-linux-$a .; done)
fi
if [ "$what" != server ]; then
  (cd webapp && npm install --no-audit --no-fund && npm run build)
fi
if [ "$what" = all ] || [ "$what" = pack ]; then
  rm -rf out && mkdir -p out/cloud-chat-ui/server/dist out/cloud-chat-ui/webapp/dist
  cp plugin.json out/cloud-chat-ui/
  cp server/dist/plugin-linux-* out/cloud-chat-ui/server/dist/
  cp webapp/dist/main.js out/cloud-chat-ui/webapp/dist/
  tar -C out -czf out/cloud-chat-ui.tar.gz cloud-chat-ui
fi
