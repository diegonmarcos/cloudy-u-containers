#!/bin/sh
# Builds the plugin bundle (run inside the image build stage and in CI): out/cloud-chat-ui.tar.gz and out/cloud-chat-ui/.
# $1 = what to build: all (default), server (needs go) or webapp (needs node).
set -eu
cd "$(dirname "$0")"
what=${1:-all}
case $what in all|server)
  (cd server && go mod tidy && for a in amd64 arm64; do CGO_ENABLED=0 GOOS=linux GOARCH=$a go build -trimpath -ldflags='-s -w' -o dist/plugin-linux-$a .; done) ;;
esac
case $what in all|webapp)
  (cd webapp && npm install --no-audit --no-fund && npm run build) ;;
esac
case $what in all|pack)
  rm -rf out && mkdir -p out/cloud-chat-ui/server/dist out/cloud-chat-ui/webapp/dist
  cp plugin.json out/cloud-chat-ui/
  cp server/dist/plugin-linux-* out/cloud-chat-ui/server/dist/
  cp webapp/dist/main.js out/cloud-chat-ui/webapp/dist/
  tar -C out -czf out/cloud-chat-ui.tar.gz cloud-chat-ui
  # the server refuses a prepackaged bundle with no .sig beside it; compose.nix turns verification off (REQUIREPLUGINSIGNATURE=false),
  # so this is a placeholder and not a signature
  echo unsigned > out/cloud-chat-ui.tar.gz.sig ;;
esac
