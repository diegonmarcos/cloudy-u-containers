#!/bin/bash
# Periodic Matomo archiving + daily auto-update
# Runs as a supervisor program while Matomo is awake
set -e

ARCHIVE_INTERVAL=1800   # 30 minutes
UPDATE_INTERVAL=86400   # 24 hours
LAST_UPDATE=0

echo "[archiver] Starting periodic archiver (every ${ARCHIVE_INTERVAL}s)"

# ─── #2105 API token (fleet CI credential) ─────────────────────────────────
# MATOMO_API_TOKEN is generated in CI (sops-create) and delivered from the vault both here
# (secrets.api-token.yaml) and to c3-services-mcp (its consumer fragment). Matomo only accepts a
# token_auth it holds hashed in user_token_auth, so register the value once for the superuser,
# idempotently, through Matomo's own model (it salts and hashes the raw value itself).
# The value is read from the environment inside PHP; it never reaches an argv or a log.
ensure_api_token() {
    [ -n "${MATOMO_API_TOKEN:-}" ] || { echo "[archiver] MATOMO_API_TOKEN not provisioned; API token not registered"; return 0; }
    php -d memory_limit=256M -r '
        define("PIWIK_INCLUDE_PATH", "/var/www/html");
        define("PIWIK_USER_PATH", "/var/www/html");
        define("PIWIK_ENABLE_DISPATCH", false);
        define("PIWIK_ENABLE_ERROR_HANDLER", false);
        define("PIWIK_ENABLE_SESSION_START", false);
        require_once PIWIK_INCLUDE_PATH . "/index.php";
        require_once PIWIK_INCLUDE_PATH . "/core/API/Request.php";
        $env = new \Piwik\Application\Environment(null);
        $env->init();
        \Piwik\FrontController::getInstance()->init();
        $m = new \Piwik\Plugins\UsersManager\Model();
        $t = getenv("MATOMO_API_TOKEN");
        $desc = "c3-services-mcp (fleet CI, #2105)";
        // Matomo 5 hashes inside getUserByTokenAuth and addTokenAuth: both take the RAW token
        if ($m->getUserByTokenAuth($t)) { echo "[archiver] API token already registered\n"; exit(0); }
        $su = $m->getUsersHavingSuperUserAccess();
        if (empty($su)) { echo "[archiver] no superuser yet; API token not registered\n"; exit(0); }
        // a stale row of ours (rotated value, or the double-hashed first attempt) is replaced, never left behind
        \Piwik\Db::query("DELETE FROM " . \Piwik\Common::prefixTable("user_token_auth") . " WHERE description = ?", [$desc]);
        $m->addTokenAuth($su[0]["login"], $t, $desc, \Piwik\Date::now()->getDatetime());
        echo "[archiver] API token registered for the superuser\n";
    ' 2>&1 | grep -E '^\[archiver\]|Error|error' || echo "[archiver] WARNING: API token registration failed (non-fatal)"
}
for _i in $(seq 1 30); do
    MYSQL_PWD="${MATOMO_DATABASE_PASSWORD}" mariadb -u "${MATOMO_DATABASE_USERNAME:-matomo}" --socket=/run/mysqld/mysqld.sock -e "SELECT 1" >/dev/null 2>&1 && break
    sleep 2
done
ensure_api_token

while true; do
    sleep "$ARCHIVE_INTERVAL"

    # ─── Archive reports ──────────────────────────────────────────────────
    echo "[archiver] Running core:archive..."
    php -d memory_limit=512M \
        /var/www/html/console core:archive \
        --force-all-websites 2>&1 || {
        echo "[archiver] WARNING: Archiving had errors (non-fatal)"
    }

    # ─── Auto-update (once per day) ──────────────────────────────────────
    NOW=$(date +%s)
    if [ $((NOW - LAST_UPDATE)) -ge "$UPDATE_INTERVAL" ]; then
        echo "[archiver] Checking for Matomo updates..."
        php -d memory_limit=512M \
            /var/www/html/console core:update --yes 2>&1 || {
            echo "[archiver] WARNING: Update check had errors (non-fatal)"
        }
        LAST_UPDATE=$NOW
    fi
done
