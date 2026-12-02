# Innodigym MCP

Local MCP server for Innodigym X1 Pro. It connects directly to the same vendor
API as the installed app. Version 0.3.0 provides 25 tools. It can import a
TrainingPeaks strength prescription, save the original targets and movement
mappings, then reconcile and sync the sets performed on the X1 Pro.

This is an unofficial integration based on the installed app and a public
reverse-engineered implementation. API schemas can change.

## Install and sign in

Use Node.js 22 or later. Clone this repository, install the dependencies,
build the server, and sign in.

```sh
git clone https://github.com/tkelkermans/innodigym-mcp.git
cd innodigym-mcp
npm ci
npm run build
npm run login
```

The login prompt hides the password. Credentials go directly to
`https://power.renhesports.com/api/app/login`. The password is not saved. The
session token is stored in `.local/session.json` with permissions `600` and is
excluded from Git. Each tool call reloads the session, so re-login does not
require restarting the server. If the vendor expires the token, run login again.

To use an existing token, run `npm run login -- --token` and enter it at the
hidden prompt. The CLI verifies the token with Innodigym before saving it.

For automated environments, login accepts `INNODIGYM_EMAIL` and
`INNODIGYM_PASSWORD` from the process environment. The server itself needs only
the saved session or `INNODIGYM_TOKEN`, never the password.

## Connect an MCP host

Run this Codex command from the repository root in a POSIX shell. It records
the absolute Node and server paths.

```sh
codex mcp add innodigym -- "$(node -p 'process.execPath')" "$PWD/dist/index.js"
```

Open a new chat or refresh MCP connections in the host after registering.
For manual configuration, replace the example server path with the absolute
path to your built `dist/index.js`. Set `INNODIGYM_TIMEZONE` to an IANA timezone
if the host uses a different timezone from your training calendar. If your
host cannot find `node`, use the full path printed by
`node -p 'process.execPath'`. [Codex TOML](config/codex.toml) · [MCP JSON](config/mcp.json)

`npm start` runs the stdio server directly. An MCP host normally launches
the process and communicates through stdin and stdout.

## Tools

| Tool | Purpose |
| --- | --- |
| `get_connection_status` | Check local session presence without exposing it |
| `get_profile` | Read account profile and settings |
| `search_exercises` | Search built-in and custom exercises, with pagination |
| `get_exercise` | Read exercise instructions, media URLs, and metadata |
| `list_workouts` | List official courses and custom reusable workouts |
| `get_workout` | Read all workout sections and steps |
| `create_workout` | Preview or save a new custom workout |
| `edit_workout` | Preview changes to a custom workout, then apply them to the reviewed revision |
| `clone_workout` | Copy an official or custom routine, optionally replacing exercises or changing sets |
| `list_plans` | List ongoing or stopped/ended plans |
| `get_plan` | Read a plan and its scheduled courses |
| `create_plan` | Preview or save a new plan from explicit dates |
| `create_plan_draft` | Save a local weekly schedule with moved or skipped dates |
| `list_plan_drafts` | Find previously saved drafts and publication status |
| `get_plan_draft` | Retrieve weekly rules, exceptions and the expanded calendar |
| `publish_plan_draft` | Preview or publish a saved draft after checking account state |
| `import_trainingpeaks_workout` | Preview or save a structured TrainingPeaks strength workout |
| `list_trainingpeaks_imports` | Find linked TrainingPeaks and Innodigym workout IDs |
| `get_trainingpeaks_import` | Read the frozen prescription and the resolved machine sets |
| `list_trainingpeaks_mappings` | Inspect remembered exercise IDs and load conventions |
| `sync_trainingpeaks_workout` | Preview or write measured results for one completed record, then verify TrainingPeaks |
| `compare_exercise_history` | Compare recorded and prescribed sets for one exercise |
| `list_history` | Read completed session summaries in a date range |
| `get_history_record` | Read one completed session, including sets if available |
| `get_statistics` | Read all-time training totals |

Example requests for a connected chat

- “Find the bench press exercises in Innodigym.”
- “Read my profile and summarize my last month of workouts.”
- “Preview a workout with 3 sets of 10 rows, 10 kg, and 60 seconds rest.”
- “Save that workout, then preview a two-week plan for Monday and Thursday.”
- “Clone my selected workout and change Rope Crunch to three sets.”
- “Draft a four-week block for Tuesday and Friday. Move the second Friday to Saturday.”
- “Import Thursday’s TrainingPeaks strength workout and show any exercises that need matching.”
- “Compare my last three Rope Crunch sessions with the selected workout.”

Vendor save tools default to `dry_run: true`. Call with `dry_run: false` to
save the requested result. Dry runs make read requests to resolve real catalog
IDs and validate account state, then build the payload locally with zero POSTs.
Saved results are read back when possible. `saved: true, verified: false` means
the save succeeded but the server could not verify its content. Inspect the app
or list the new records before retrying. Network failures during a write report
an unknown outcome and are never automatically retried.

## Creation details

- A workout is a reusable custom program. Completed sessions appear in history.
- New workouts support warm-up, strength, and stretch, with Standard or
  Eccentric resistance on the X1 Pro.
- Select actual exercise IDs with `search_exercises`. `count` is repetitions
  or seconds according to the exercise's `countType`.
- `load_kg` is the app's sideWeight value in kilograms, limited to `0..60` for
  the X1 Pro. It converts once to integer tenths of kg. The server does not
  multiply or divide the input by cable count. A bodyweight exercise requires 0.
- For eccentric sets, specify `mode: "eccentric"`, `eccentric_kg` (return) and
  `concentric_kg` (pull). Both values are per cable. Edit and clone accept the
  same fields.
- Plan dates use `YYYY-MM-DD`, today or later, within a 1–4 week period. Assign
  one or more existing workout IDs to each explicit session date. This does not
  automatically repeat a weekly template.
- The API allows one ongoing plan. This server reports an existing plan and
  never stops or replaces it automatically. Manage that plan in the app first.

## TrainingPeaks round trip

1. Retrieve the dated prescription with the connected TrainingPeaks tools.
   Preview it with `import_trainingpeaks_workout`. Resolve ambiguous exercises
   and specify whether a generic weight is per side or total. Save with
   `dry_run: false`. Explicit choices become defaults for later imports.
   Pass `remember_mappings: false` for a one-off choice.
2. Complete the workout and find its `sportRecordId` in `list_history`. Call
   `sync_trainingpeaks_workout` with `trainingpeaks_workout_id` and `record_id`.
   The preview compares each recorded set with the original imported target.
   Subsequent Innodigym routine edits leave that target available. Imports
   created before v3 have no historical snapshot.
3. If the record omits the course link, pass its `plan_id` or confirm the
   association after checking the workout and date. If repeated sets cannot
   be assigned unambiguously, map the reported one-based `record_row` to its
   `block.exercise.set` key via `set_links`. Use `null` for an extra row.
   Extra and skipped sets appear in the preview. A resistance setting alone
   cannot establish that reps or time were performed.
4. With the local TrainingPeaks client configured, review the proposed values
   and repeat the same call with `dry_run: false` and the preview’s
   `revision` as `expected_revision`. The tool writes measured values to existing sets on
   the signed-in athlete’s calendar and reads them back. A repeated call can
   return `already_synced` without writing. Review conflicts before continuing.
   Avoid simultaneous edits in another TrainingPeaks client during the save.

For example, two sets of 15 reps at 5 kg can finish as 15 and 12. The sync
retains 15 in both prescribed cells and records 15 and 12 in the executed
cells. The hosted connector's `mark_complete` operation copies targets and
cannot represent this result.

**Local TrainingPeaks setup.** On macOS, Linux or WSL, install and sign in to the
Python `tp-mcp` client. In its activated Python environment, run
`python -c 'import sys; print(sys.executable)'`. Set `INNODIGYM_TP_PYTHON` to
that path in your MCP host’s server environment and reload the connection. The
adapter uses the local client’s sign-in. For manual entry, supply fresh
`tp_get_strength_workout` output as `trainingpeaks_detail` to see the results
to enter and verify them after saving. [TrainingPeaks client](https://github.com/JamsusMaximus/trainingpeaks-mcp)

To repeat the release's optional acceptance test, create a temporary strength workout named
`Innodigym sync validation`, with one Cable Crunch exercise and two sets of
15 reps at 5 kg (`WeightKg`). With the interpreter configured in your shell,
run `node dist/tp-companion.js validate WORKOUT_ID`. Review the 15/12 preview
and rerun with its revision as the last argument. Remove the temporary workout
after verification. Sync receipts are scoped to the TrainingPeaks calendar.

## Workout editing, plans and history

**Workout edits and clones.** Read the workout, choose its section and one-based
step position, and preview the requested edits. To apply an edit, pass the
returned `revision` as `expected_revision` with the same changes. The tool
re-reads the workout, checks the revision, and verifies the prescription after
saving. The vendor supplies no atomic compare-and-save operation. Close any
other editor before making simultaneous changes to the same workout.

**Recurring plans.** Give `create_plan_draft` a start date, a week count, and
weekday rules (Monday is 1). Each exception names the original date and an
optional destination. Omitting the destination skips that occurrence. Drafts
persist locally across chats. You can preview schedules alongside an ongoing
plan and publish when the account has room for it. New email logins retain
access across sign-ins using a digest of the login address. Older sessions and
tokens imported directly use session-scoped drafts that may become inaccessible
when the token changes.

**TrainingPeaks.** In a host with both MCPs connected, find the dated session
with `tp_get_strength_workouts`, retrieve it with `tp_get_strength_workout`,
and pass the parsed detail to `import_trainingpeaks_workout`. The preview
matches unique exercise names and asks for a selection when ambiguous. It
preserves prescribed set order, including alternating circuit rounds. Specify
the load basis for generic weights and review any unsupported metrics. The
default rest is 60 seconds when the source omits rest. Saving sends the
selected routine, source reference and included notes to Innodigym.

**History.** Select an exercise ID and date range, optionally supplying a
reference routine or a plan ID with record links. The tool scans up to 40 recent
records for matching sessions, aligns sets in order, and reports each target,
recorded value and difference. Targets come from the current routine, which
may have changed since the session. Bodyweight records suppress placeholder
loads. Load differences require comparable Standard mode values.

## Configuration

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `INNODIGYM_SESSION_FILE` | Project `.local/session.json` | Local token file |
| `INNODIGYM_TOKEN` | Unset | Token instead of a session file |
| `INNODIGYM_LANGUAGE` | `en` | API `languageId` |
| `INNODIGYM_TIMEZONE` | Host timezone | Local plan clock and history dates |
| `INNODIGYM_DRAFT_DIR` | `plan-drafts` beside the session file | Local plan draft and publication receipt storage |
| `INNODIGYM_IMPORT_DIR` | `strength-imports` beside the session file | Private snapshots and remembered mappings, scoped like plan drafts |
| `INNODIGYM_TP_PYTHON` | Unset | Absolute path to the authenticated local TrainingPeaks client's Python interpreter |

The vendor host is fixed. Tokens cannot be redirected to a configured proxy.
Requests have time and response-size limits, reject redirects, and avoid
returning credential fields or raw network errors. There are no automatic
background requests or analytics.

## Verification and limits

```sh
npm test
npm run check
npm run verify:live
```

The offline suite uses Python 3 on macOS or Linux for the optional TrainingPeaks
writer's file-lock tests. It covers credential storage, API errors and response limits,
weight conversion, input validation, duplicate prevention, write/read-back
behavior, concurrent creates, dry runs, and an actual MCP stdio session.

`verify:live` uses the current session through the actual MCP transport, performs
account reads and previews, and temporarily creates a local draft in an isolated
directory. Its report at `.local/live-verification.json` contains check statuses
and aggregate counts and is excluded from Git.
Record detail checks run when the account has completed sessions.

### Known limits

- The X1 Pro display and the app have been checked for the same eccentric
  prescription. Actual cable force and combined two-cable resistance remain
  unmeasured. The public implementation interprets `sideNum=2` as per-cable
  load with twice that total.
- Custom workout duration/capacity fields use the observed editor estimates.
  Their exact calculation and displayed duration are not confirmed.
- History endpoints may cap returned records. Narrow date ranges when a result
  could be truncated; the server does not claim a complete export.

Sources and attributions appear in [Third-party notices](THIRD_PARTY_NOTICES.md).
