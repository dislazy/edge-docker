# Edge Docker Sync

Tencent EdgeOne Pages Functions app for triggering a GitHub Actions workflow to sync Docker images to Aliyun Container Registry.

## Features

- Multi-user login (accounts stored in EdgeOne PG, shared history data).
- Password-protected web UI.
- 30-minute signed login cookie.
- Server-side GitHub repository dispatch.
- Docker pull command generation after dispatch succeeds.
- Single-image sync form with reusable history stored in EdgeOne PG.
- Live sync status: the page polls history every 10s after dispatch and shows success/failure (with error details from the workflow log tail).
- History page: search box, per-record delete, logout button.
- Server-side input validation (image reference / region / namespace regex, platform whitelist) to prevent shell injection in the workflow.
- `/healthy` health check endpoint.

## Project Structure

```text
functions/
  index.js       # Shared EdgeOne Pages Function entry
  login/index.js # /login route entry
  sync/index.js  # /sync route entry
  history/index.js # /history route entry
  healthy/index.js # /healthy route entry
.edgeone/
  meta.json      # EdgeOne project route metadata
  project.json   # EdgeOne project metadata
```

This project is implemented as an EdgeOne function instead of a static `index.html` because it needs server-side secrets and authentication. The GitHub token must stay on the server and must not be shipped to browser JavaScript.

## Required Environment Variables

Configure these variables in Tencent EdgeOne:

| Name | Required | Description |
| --- | --- | --- |
| `PASSWORD` | No | Emergency master password: logs in with any username. Kept as fallback if the users table is unavailable. |
| `GITHUB_TOKEN` | Yes | GitHub token used to call repository dispatch. |
| `REPO_OWNER` | Yes | GitHub repository owner. |
| `REPO_NAME` | Yes | GitHub repository name. |
| `SESSION_SECRET` | Yes* | Secret used to sign login cookies. Set a strong random value. If omitted, `PASSWORD` is used, but login is refused if both are missing. (*required once `PASSWORD` is removed) |
| `ALIYUN_REGISTRY` | No | Default registry, for example `registry.cn-shanghai.aliyuncs.com`. |
| `ALIYUN_NAME_SPACE` | No | Default Aliyun namespace. |
| `EDGE_DOCKER_URL` | Yes | EdgeOne PG Data API URL (`…/rest/v1`). |
| `EDGE_DOCKER_PUBLISHABLE_KEY` | No | Public key (`pk_`). Not used by the server; kept for reference. |
| `EDGE_DOCKER_SECRET_KEY` | Yes | Secret key (`sk_`), server-only, bypasses RLS. |
| `SYNC_CALLBACK_TOKEN` | Yes | Bearer token for the `/sync-result` callback. Must equal the GitHub secret `SYNC_CALLBACK_TOKEN`. Generate a strong random value. |

The local `.env` file is ignored by Git and should not be committed.

## GitHub Repository Secrets

Configure these in GitHub → repo → Settings → Secrets and variables → Actions:

| Name | Required | Description |
| --- | --- | --- |
| `DOCKER_USERNAME` | Yes | Aliyun registry login username. |
| `DOCKER_PASSWORD` | Yes | Aliyun registry login password. |
| `SOURCE_USERNAME` | No | Source registry username (only if the source registry requires login, e.g. private Docker Hub images). |
| `SOURCE_PASSWORD` | No | Source registry password. |
| `SYNC_CALLBACK_URL` | Yes | Full callback URL: `https://<your-domain>/sync-result`. Without it, sync results are never written back and the page keeps showing "syncing". |
| `SYNC_CALLBACK_TOKEN` | Yes | Must be identical to the EdgeOne env `SYNC_CALLBACK_TOKEN`. |

## Database Setup

Run both scripts in the EdgeOne PG SQL editor. Both are idempotent (safe to re-run on an existing database):

1. `sql/init_history.sql` — creates `docker_sync_history`, adds sync-result columns (`sync_status`, `sync_message`, `synced_at`) and the unique index on `key` if missing, seeds initial data.
2. `sql/init_users.sql` — creates `docker_users`, adds login-protection columns (`failed_attempts`, `locked_until`) if missing.

No manual schema changes are needed beyond running these two scripts; the `historyId` callback flow uses the existing `id` primary key.

## Adding Users

Accounts live in the `docker_users` table and are shared — all users see the same history data. Passwords are stored as PBKDF2-SHA256 hashes (salted, 100000 iterations), never in plain text.

Generate a new account (requires Node.js 18+):

```bash
node scripts/gen-user.mjs <username> <password>
```

The script prints an `insert ... on conflict` SQL statement. Paste and run it in the EdgeOne PG SQL editor. Re-running with the same username updates that user's password.

Alternatively set the `PASSWORD` environment variable to use an emergency master password that logs in with any username — useful if the users table is temporarily unavailable. Remove it once normal accounts are in place (and set `SESSION_SECRET` first).

Login protection: after 5 failed password attempts an account is locked for 15 minutes. The emergency master password is not subject to lockout.

## GitHub Token Permissions

The token must be able to call:

```text
POST /repos/{owner}/{repo}/dispatches
```

For a fine-grained GitHub token, grant access to the target repository and allow Actions/workflow dispatch related write access as required by GitHub.

## Routes

| Path | Method | Description |
| --- | --- | --- |
| `/` | `GET` | Main Docker image sync UI. Requires login. |
| `/login` | `GET` | Login page. |
| `/login` | `POST` | Username + password verification (users table or fallback password) and cookie creation. |
| `/sync` | `POST` | Sends the GitHub repository dispatch request. Requires login. Validates all image fields server-side (max 10 images per request). |
| `/sync-result` | `POST` | Workflow callback (Bearer `SYNC_CALLBACK_TOKEN`); writes status + log tail into history. |
| `/history` | `DELETE` | Deletes one history record by `key`. Requires login. |
| `/logout` | `GET/POST` | Clears the login cookie and redirects to `/login`. |
| `/history` | `GET` | Returns previously submitted image sync history from EdgeOne PG. Requires login. |
| `/history-page` | `GET` | Renders a table of source and target image history. Requires login. |
| `/healthy` | `GET` | Health check endpoint. |

## Image History

After `/sync` successfully sends the GitHub dispatch request, the app upserts the submitted image mapping into EdgeOne PG (`docker_sync_history`), keyed and deduplicated by source image without tag. Each row records the platform (`linux/amd64` by default, or `linux/arm64`).

Initial historical data is seeded by `sql/init_history.sql`. Reads are ordered by `updated_at` descending so the history page shows the latest sync first.

Example:

```text
source: mattermost/mattermost-team-edition:11.8.3
history key: mattermost/mattermost-team-edition
target name: mattermost-team-edition:11.8.3
```

If the same history key is synced again with a newer tag, the latest submitted value replaces the old one.

## Dispatch Payload

The function sends this event to GitHub:

```json
{
  "event_type": "sync_docker",
  "client_payload": {
    "images": [
      {
        "source": "vaultwarden/server:1.26.0",
        "target": "bitwarden:1.26.0",
        "region": "shanghai",
        "namespace": "mirco_service",
        "platform": "linux/amd64"
      }
    ],
    "message": "github action sync"
  }
}
```

Your GitHub Actions workflow should listen for:

```yaml
on:
  repository_dispatch:
    types: [sync_docker]
```

## Deployment Notes

1. Push the repository to GitHub.
2. Connect or deploy the project through Tencent EdgeOne Pages.
3. Configure the required environment variables in EdgeOne.
4. Run `sql/init_users.sql` in the EdgeOne PG SQL editor to create the users table.
5. Create an account: `node scripts/gen-user.mjs <username> <password>` and run the printed SQL in the PG editor.
6. Visit `/login`, sign in with the account, then use `/` to submit image sync jobs.

Recommended EdgeOne Pages build settings:

| Setting | Value |
| --- | --- |
| Framework preset | Other / None |
| Root directory | `/` |
| Install command | `npm ci` |
| Build command | Empty, or `echo "no build"` if required |
| Output directory | `.` |

Do not set the output directory to `.edgeone`. The deployable source includes the root-level `functions/` directory; using `.edgeone` as the output directory can produce an artifact with only metadata files and cause every route to return 404.

## Security Notes

- Workflow shell steps take all external inputs via `env` (no expression interpolation into shell); docker logins use `--password-stdin`.
- Callback/notification JSON is built with `jq` to avoid quoting/injection issues.
- Do not commit `.env`.
- Use a GitHub token scoped only to the required repository.
- Set `SESSION_SECRET` to a strong random value in production.
- Rotate `GITHUB_TOKEN` if it has ever been exposed in browser code or logs.
