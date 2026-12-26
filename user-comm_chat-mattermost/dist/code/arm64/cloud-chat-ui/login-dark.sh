#!/bin/sh

# ╔══════════════════════════════════════════════════════════════════╗
# ║                                                                  ║
# ║   GENERATED FILE — DO NOT EDIT                                   ║
# ║                                                                  ║
# ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/login-dark.sh
# ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
# ║   Rebuild: ./9_others/build.sh
# ║                                                                  ║
# ║   Manual edits will be overwritten on next build.                ║
# ║                                                                  ║
# ╚══════════════════════════════════════════════════════════════════╝

# #2457 the login and signup pages render dark: the web app's plugins are not loaded there, so the style goes into root.html.
# $1 = the client directory. Run by the image build and by CI on the throwaway server.
set -eu
css=$(tr -d '\n' < "$(dirname "$0")/login-dark.css")
grep -q 'id="c3-dark"' "$1/root.html" || sed -i "s|</head>|<style id=\"c3-dark\">$css</style></head>|" "$1/root.html"
grep -q 'id="c3-dark"' "$1/root.html"
