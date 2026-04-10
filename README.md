# factorial-slack

Daily Slack digest with HR highlights from **Factorial HR**:

- 🏖️ Employees absent today (vacations, sick leave, any absence type)
- 🎂 Birthdays today
- 🎊 Work anniversaries today (including years at the company)

Runs **automatically Monday–Friday at 7:00 AM Spain time** via GitHub Actions. No servers, no extra cost.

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
4. Copy the value — it is only shown once.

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

### 4. Enable GitHub Actions

The workflow is already included at `.github/workflows/daily-notify.yml`.
GitHub will detect it automatically on the first push to `main`.

To test it **manually before waiting for the next scheduled run**:
1. Go to the **Actions** tab of the repository.
2. Select the **"Daily HR Digest → Slack"** workflow.
3. Click **Run workflow → Run workflow**.

---

## Adjusting the schedule

The `.github/workflows/daily-notify.yml` file uses a cron expression in UTC:

```yaml
# 7:00 AM Spain winter time (CET = UTC+1)
- cron: '0 6 * * 1-5'
```

| Desired Spain time | CET (Oct–Mar) | CEST (Mar–Oct) |
|---|---|---|
| 7:00 | `0 6 * * 1-5` | `0 5 * * 1-5` |
| 8:00 | `0 7 * * 1-5` | `0 6 * * 1-5` |
| 9:00 | `0 8 * * 1-5` | `0 7 * * 1-5` |

> GitHub Actions can be delayed by up to ~15 minutes for cron jobs on low-activity repositories. This is normal.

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

---

## API version

The script uses Factorial API version `2026-04-01`.
If Factorial releases a new version, update the `API_VERSION` constant in `src/index.js`.
