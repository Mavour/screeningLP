# Scanner-only VPS rollout

Complete and report each stage before continuing. Use the existing `Mavour/screeningLP` checkout. Run PM2 restart commands only for `technical-scanner-worker` and `technical-scanner-api`.

## 1. Preflight

```bash
hostname
id -un
pm2 status
node -v
df -h "$HOME"
```

Confirm the scanner processes' working directories with `readlink -f /proc/<pid>/cwd`. For a first deployment, identify the existing repository checkout and any scanner database or configuration already present. Keep the PM2 process list for comparison.

## 2. Backup in the verified checkout

```bash
set -euo pipefail
umask 077
test "$(git branch --show-current)" = main
test -z "$(git status --porcelain --untracked-files=no)"
git log -1 --oneline
backup_dir="$PWD/data/backup-technical-scanner-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -m 700 "$backup_dir"
scanner_pid="$(pm2 pid technical-scanner-worker)"
scanner_env="$PWD/technical-scanner/.env"
if [[ "$scanner_pid" =~ ^[1-9][0-9]*$ ]]; then
  test "$(readlink -f "/proc/$scanner_pid/cwd")" = "$PWD"
  live_env="$(tr '\0' '\n' < "/proc/$scanner_pid/environ" | sed -n 's/^SCANNER_ENV_FILE=//p')"
  live_db="$(tr '\0' '\n' < "/proc/$scanner_pid/environ" | sed -n 's/^SCANNER_DB=//p')"
  scanner_env="${live_env:-$scanner_env}"
  if [[ -n "$live_db" ]]; then export SCANNER_DB="$live_db"; fi
fi
if [[ -f "$scanner_env" ]]; then install -m 600 "$scanner_env" "$backup_dir/scanner.env"; fi
cp technical-scanner/ecosystem.config.cjs "$backup_dir/"
node --env-file-if-exists="$scanner_env" --input-type=module - "$backup_dir" "$scanner_pid" <<'NODE'
import { existsSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
const source = resolve(process.env.SCANNER_DB ?? 'data/technical-scanner.sqlite');
const active = /^[1-9][0-9]*$/.test(process.argv[3] ?? '');
if (!existsSync(source)) {
  if (active) throw new Error('Active scanner database not found');
  console.log('Scanner database does not exist yet');
} else {
  const db = new DatabaseSync(source, { readOnly: true });
  const filename = resolve(process.argv[2], 'technical-scanner.sqlite');
  try {
    if (db.prepare('PRAGMA application_id').get().application_id !== 1179931459) throw new Error('Unexpected DB identity');
    await backup(db, filename);
  } finally {
    db.close();
  }
  chmodSync(filename, 0o600);
  const copy = new DatabaseSync(filename, { readOnly: true });
  try {
    if (Object.values(copy.prepare('PRAGMA quick_check').get())[0] !== 'ok') throw new Error('Backup check failed');
  } finally {
    copy.close();
  }
  console.log('Scanner SQLite backup passed quick_check');
}
NODE
printf '%s\n' "$backup_dir"
```

## 3. Install and test the verified commit

```bash
git fetch origin main
git log --oneline HEAD..origin/main
# Set release_commit to the hash reviewed for this release.
test "$(git rev-parse origin/main)" = "$release_commit"
git merge --ff-only "$release_commit"
node --test technical-scanner/scanner.test.mjs
```

Preserve the existing scanner env path and PM2 overrides. The template uses `technical-scanner/.env`. For a first deployment create that file with mode 600 and configure the same new bearer on the FinTrack backend.

## 4. Restart and check the two scanner processes

Use the existing scanner PM2 launch options if they differ from the tracked template.

```bash
pm2 startOrRestart technical-scanner/ecosystem.config.cjs --only technical-scanner-worker --update-env
pm2 startOrRestart technical-scanner/ecosystem.config.cjs --only technical-scanner-api --update-env
node --env-file="$scanner_env" --input-type=module <<'NODE'
const root = 'http://127.0.0.1:' + (process.env.SCANNER_PORT ?? 9012) + '/internal/technical-scanner/v1';
const headers = { authorization: 'Bearer ' + process.env.SCANNER_API_TOKEN };
if ((await fetch(root + '/results')).status !== 401) throw new Error('Anonymous request was not rejected');
for (const endpoint of ['/health', '/results?mode=dlmm&limit=1']) {
  const response = await fetch(root + endpoint, { headers, signal: AbortSignal.timeout(4000) });
  const data = await response.json();
  if (!response.ok || (endpoint === '/health' && !data.healthy)) throw new Error(JSON.stringify(data));
  console.log(JSON.stringify(endpoint === '/health' ? data : { total: data.total, sample: data.data[0] }));
}
NODE
pm2 status
```

Check lane health and a fresh candle response, and compare the other PM2 processes with the preflight list. The new history key rebuilds in the background and preserves legacy history and event IDs. If rollback is needed, stop the two scanner processes and run their previous code revision with the verified scanner configuration. Restore the SQLite backup only if the database requires recovery.
