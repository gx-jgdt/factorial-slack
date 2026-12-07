# factorial-slack

Daily Slack digest with HR highlights from **Factorial HR**:

- 🏖️ Employees absent today (vacations, sick leave, any absence type), grouped by leave type
- 🏠 Employees working remotely today
- 🎂 Birthdays today
- 🎊 Work anniversaries today (including years at the company)
- 🆕 New joiners starting today

Runs **twice a day, at 9:00 and 12:00 Spain time**, on GitHub Actions. No servers, no extra cost.

---

## Prerequisites

- **Factorial HR** account with administrator role
- **Slack** workspace with permission to create apps
- **GitHub** repository (this one)

---

## Setup

### 1. Factorial API Key

1. Log in to Factorial as an administrator.
2. Go to **Settings → Integrations → API Keys**.
3. Click **New API Key**, give it a name (e.g. `factorial-slack`) and save.
4. Copy the value - it is only shown once.

### 2. Slack Incoming Webhook

1. Go to [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App → From scratch**.
2. Give it a name (e.g. `HR Digest`) and select your workspace.
3. In the left sidebar, go to **Incoming Webhooks** and enable it.
4. Click **Add New Webhook to Workspace**, choose the channel where you want to receive messages and authorise.
5. Copy the webhook URL (`https://hooks.slack.com/services/...`).

### 3. Add GitHub Secrets

1. In this repository, go to **Settings → Secrets and variables → Actions**.
2. Create two secrets with **New repository secret**:

| Name | Value |
|---|---|
| `FACTORIAL_API_KEY` | The Factorial API Key from step 1 |
| `SLACK_WEBHOOK_URL` | The Slack webhook URL from step 2 |

> If you ever rotate the Factorial API key, remember to update this secret too - otherwise the next run fails with a `401`.

### 4. Enable GitHub Actions

The workflow is already included at `.github/workflows/daily-notify.yml`.
GitHub will detect it automatically on the first push to `main`.

To run it **manually** at any time:

1. Go to the **Actions** tab of the repository.
2. Select the **"Daily HR Digest → Slack"** workflow.
3. Click **Run workflow → Run workflow**.

> This posts to the real channel. To check a run without posting anything, tick **Dry run** in the
> dialog: the job fetches from Factorial with the real secrets and prints the Slack payload to the
> log instead of sending it. cron-job.org sends no inputs, so its scheduled runs always post.

---

## Scheduling

The workflow declares **only** `workflow_dispatch` - it has no `schedule:` block. GitHub's own cron was removed because runs on public runners were being delayed by up to ~15 minutes, which is unacceptable for a digest that should land before the working day starts.

Instead, an external scheduler ([cron-job.org](https://cron-job.org)) fires the workflow at exact times by calling the GitHub API:

```
POST https://api.github.com/repos/gx-jgdt/factorial-slack/actions/workflows/daily-notify.yml/dispatches
Body: {"ref": "main"}
```

**To change the run times, edit the job in cron-job.org - not this repository.** There is nothing schedule-related left in the workflow file.

Because the dispatch specifies `ref: main`, every run checks out whatever is currently on `main`. A push to `main` therefore takes effect on the next scheduled trigger, with no separate deployment step.

---

## Local testing

```bash
# 1. Copy the example file and fill in your credentials
cp .env.example .env
# edit .env with your favourite editor

# 2. Export the variables and run
export $(cat .env | xargs) && node src/index.js
```

Requires **Node.js 18+** with no npm dependencies to install.

### Previewing without posting

`--dry-run` prints the Slack payload as JSON and sends nothing. `SLACK_WEBHOOK_URL` is not required in this mode:

```bash
FACTORIAL_API_KEY=your_key node src/index.js --dry-run
```

Paste the output into Slack's [Block Kit Builder](https://app.slack.com/block-kit-builder) to see exactly how the message will render.

---

## How return dates are calculated

A leave's `finish_on` is the **last day of the absence**, not the day the employee is back. The digest reports the first day they are actually working again, which means skipping:

- **Weekends** - an absence ending on a Friday reads `back Monday`.
- **Public holidays** - fetched per location from `/resources/holidays/company_holidays`.

Holiday calendars are location-specific: each Factorial location has its own, and each employee is matched to theirs via `location_id`. A UK employee is not moved by a Spanish public holiday, and vice versa. Half-day holidays are treated as working days.

If an employee has no known location, or the holidays endpoint is unavailable, the calculation falls back to weekends only and the run continues normally.

---

## Factorial endpoints used

All read-only, under `https://api.factorialhr.com/api/2026-07-01/resources`:

| Endpoint | Purpose |
|---|---|
| `/employees/employees` | Names, teams, locations, birthdays, start dates |
| `/teams/teams` | Team names (optional - degrades gracefully) |
| `/timeoff/leaves` | Approved absences for today |
| `/holidays/company_holidays` | Public holidays per location (optional) |

---

## API version

The script uses Factorial API version `2026-07-01` ("Bessel").

Factorial ships a new version each quarter and supports each one for about a year. When a version is being retired it does not fail cleanly: it starts rejecting a *random share* of requests with HTTP `410`, and that share grows until the cut-off date. A run that fails with `410` while the next one succeeds is this, not an outage.

To move to a newer version, update the `API_VERSION` constant in `src/index.js` and check the changelog for breaking changes. Every resource ID in this script is normalised with `String()` before it is used as a key, so the `2026-07-01` change from integer to string IDs needed no code change.
