#!/usr/bin/env bash
# Builds a throwaway database from every migration, with Supabase's own default grants, and
# runs supabase/tests/*.sql against it. Needs a local Postgres 17 you may create databases on
# (standard PGHOST / PGUSER / PGPASSWORD). Never point this at a real project.
set -euo pipefail
cd "$(dirname "$0")/.."
DB=coachapp_test
case "${PGHOST:-local}" in *supabase.co*|*supabase.com*) echo "refusing: PGHOST looks like a hosted project"; exit 2;; esac
run() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }
run -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>&1 | grep -v "does not exist" || true
run -d "$DB" -f supabase/tests/_supabase_stub.psql
for f in supabase/migrations/*.sql; do run -d "$DB" -f "$f" >/dev/null 2>/tmp/coachapp-mig.$$ || { echo "MIGRATION FAILED: $f"; cat /tmp/coachapp-mig.$$; exit 1; }; done
rm -f /tmp/coachapp-mig.$$
fail=0
for t in supabase/tests/*.test.sql; do
  if out=$(run -At -d "$DB" -f "$t" 2>&1); then echo "pass  $(basename "$t")"; else echo "FAIL  $(basename "$t")"; echo "$out" | grep -E "FAIL|ERROR" ; fail=1; fi
done
run -d postgres -c "drop database if exists $DB"
exit $fail
