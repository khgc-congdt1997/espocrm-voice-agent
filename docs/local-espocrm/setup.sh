#!/usr/bin/env bash
# Run EspoCRM locally (PHP built-in server + PostgreSQL) so the tests have a CRM they can write to
# without touching the public demo. Needs PHP 8.3+ with pdo_pgsql, and PostgreSQL 15+.
#   ./docs/local-espocrm/setup.sh            -> http://127.0.0.1:8080/  (admin / 1)
set -euo pipefail
VER=${ESPO_VERSION:-10.1.4}
DIR=${ESPO_DIR:-$HOME/espocrm-$VER}
DB=${ESPO_DB:-espocrm}
PGHOST=${PGHOST:-127.0.0.1}; PGUSER=${PGUSER:-postgres}; PGPASSWORD=${PGPASSWORD:-}
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ ! -d "$DIR" ]; then
  curl -sSL -o /tmp/espo.zip "https://github.com/espocrm/espocrm/releases/download/$VER/EspoCRM-$VER.zip"
  unzip -q /tmp/espo.zip -d "$(dirname "$DIR")" && mv "$(dirname "$DIR")/EspoCRM-$VER" "$DIR"
fi
cd "$DIR"
if ! grep -q "'isInstalled' => true" data/config-internal.php 2>/dev/null; then
  psql -h "$PGHOST" -U "$PGUSER" -c "create database $DB;" || true
  I="php install/cli.php"
  $I -a main -d "user-lang=en_US"
  $I -a step1 -d "license-agree=1"
  $I -a settingsTest -d "hostName=$PGHOST:5432&dbName=$DB&dbUserName=$PGUSER&dbUserPass=$PGPASSWORD&dbPlatform=Postgresql"
  $I -a setupConfirmation -d "host-name=$PGHOST:5432&db-name=$DB&db-user-name=$PGUSER&db-user-password=$PGPASSWORD&db-platform=Postgresql&site-url=http://127.0.0.1:8080"
  $I -a saveSettings -d "site-url=http://127.0.0.1:8080"
  $I -a buildDatabase
  $I -a createUser -d "user-name=admin&user-pass=1"
  $I -a savePreferences -d "dateFormat=MM/DD/YYYY&timeFormat=hh:mm a&timeZone=UTC&weekStart=0&defaultCurrency=USD&thousandSeparator=,&decimalMark=."
  $I -a finish
fi
( ESPO_ROOT="$DIR" PHP_CLI_SERVER_WORKERS=4 php -S 127.0.0.1:8080 -t public "$HERE/router.php" > /tmp/espocrm-php.log 2>&1 & )
sleep 2
# Seed: a few accounts, and an existing "John Smith" so the duplicate warning can be tested.
for a in "Acme Corporation" "Globex" "Initech"; do
  curl -s -u admin:1 -H 'Content-Type: application/json' -d "{\"name\":\"$a\"}" http://127.0.0.1:8080/api/v1/Account > /dev/null
done
curl -s -u admin:1 -H 'Content-Type: application/json' -d '{"firstName":"John","lastName":"Smith","emailAddress":"john.smith@example.com"}' http://127.0.0.1:8080/api/v1/Contact > /dev/null
echo "EspoCRM running at http://127.0.0.1:8080/ (admin / 1)"
