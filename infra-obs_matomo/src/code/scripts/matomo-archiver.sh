#!/bin/bash
# Periodic Matomo archiving + daily auto-update
# Runs as a supervisor program while Matomo is awake
set -e

ARCHIVE_INTERVAL=1800   # 30 minutes
UPDATE_INTERVAL=86400   # 24 hours
LAST_UPDATE=0

echo "[archiver] Starting periodic archiver (every ${ARCHIVE_INTERVAL}s)"

# ─── #2105 read-only API user (fleet CI credential) ────────────────────────
# MATOMO_READONLY_TOKEN is generated in CI (sops-create) and delivered from the vault both here
# (secrets.readonly-token.yaml) and to c3-services-mcp (its consumer fragment, key MATOMO_API_TOKEN).
# It belongs to a dedicated user (c3-readonly) with VIEW access to every site and nothing else, so
# any write method is refused by Matomo itself. Matomo only accepts a token_auth it holds hashed in
# user_token_auth; the value is registered idempotently through Matomo's own model (it salts and
# hashes the raw value itself). The superuser token of the first #2105 fix is revoked on every run.
# Re-run on every archive cycle so a site added later gets view access too.
# The value is read from the environment inside PHP; it never reaches an argv or a log.
ensure_api_token() {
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
        $tbl = \Piwik\Common::prefixTable("user_token_auth");
        // revoke the superuser token of the first #2105 fix (its row carries this description)
        $n = \Piwik\Db::query("DELETE FROM $tbl WHERE description = ?", ["c3-services-mcp (fleet CI, #2105)"])->rowCount();
        if ($n) echo "[archiver] superuser API token revoked\n";
        $t = getenv("MATOMO_READONLY_TOKEN");
        if (!$t) { echo "[archiver] MATOMO_READONLY_TOKEN not provisioned; read-only API user not set up\n"; exit(0); }
        if (empty($m->getUsersHavingSuperUserAccess())) { echo "[archiver] Matomo not installed yet; read-only API user not set up\n"; exit(0); }
        $ro = "c3-readonly";
        $desc = "c3-services-mcp read-only (fleet CI, #2105)";
        $u = $m->getUser($ro);
        if (empty($u)) {
            $m->addUser($ro, password_hash(md5(bin2hex(random_bytes(32))), PASSWORD_BCRYPT), "c3-readonly@noreply.invalid", \Piwik\Date::now()->getDatetime());
            echo "[archiver] read-only API user created\n";
        } elseif (!empty($u["superuser_access"])) {
            $m->setSuperUserAccess($ro, false);
            echo "[archiver] superuser access removed from the read-only API user\n";
        }
        // view on every site, never more: any other access row of this user is replaced by view
        $have = [];
        foreach ($m->getSitesAccessFromUser($ro) as $a) $have[(int)$a["site"]] = $a["access"];
        $want = array_map("intval", (new \Piwik\Plugins\SitesManager\Model())->getSitesId());
        $fix = array_values(array_filter($want, function ($id) use ($have) { return ($have[$id] ?? "") !== "view"; }));
        if ($fix) {
            $m->deleteUserAccess($ro, $fix);
            $m->addUserAccess($ro, "view", $fix);
            echo "[archiver] view access granted on " . count($fix) . " site(s)\n";
        }
        // Matomo 5 hashes inside getUserByTokenAuth and addTokenAuth: both take the RAW token
        $owner = $m->getUserByTokenAuth($t);
        if ($owner && $owner["login"] === $ro) { echo "[archiver] read-only API token already registered\n"; exit(0); }
        // a stale row of ours (rotated value) is replaced, never left behind
        \Piwik\Db::query("DELETE FROM $tbl WHERE description = ?", [$desc]);
        $m->addTokenAuth($ro, $t, $desc, \Piwik\Date::now()->getDatetime());
        echo "[archiver] read-only API token registered\n";
    ' 2>&1 | grep -E '^\[archiver\]|Error|error' || echo "[archiver] WARNING: API user/token setup failed (non-fatal)"
}
for _i in $(seq 1 30); do
    MYSQL_PWD="${MATOMO_DATABASE_PASSWORD}" mariadb -u "${MATOMO_DATABASE_USERNAME:-matomo}" --socket=/run/mysqld/mysqld.sock -e "SELECT 1" >/dev/null 2>&1 && break
    sleep 2
done
ensure_api_token

while true; do
    sleep "$ARCHIVE_INTERVAL"
    ensure_api_token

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
