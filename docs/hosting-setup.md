# Hosting setup

Sifter runs as one private Google Cloud Run service that serves every configured Google Workspace account. This guide sets it up from scratch. Most of it is one script, run twice.

Nothing here is tied to particular domains: the accounts Sifter manages are configuration, set in step 5 and changeable at any time.

## What gets created

| Resource | Purpose |
| --- | --- |
| Cloud Run service `sifter` | The service. Private: only Sifter's own service account can call it. Scales to zero when idle. |
| Service account `sifter-runtime` | What the service runs as. Acts on each Workspace mailbox through domain-wide delegation, signing its own tokens, so no key file ever exists. |
| Service account `sifter-deploy` | What GitHub Actions deploys as. Can push images and deploy the service, nothing else. |
| Workload Identity Federation pool `github` | Lets only this GitHub repository's workflows act as `sifter-deploy`, without a stored key. |
| Artifact Registry repository `sifter` | Holds the service's container images. |
| Pub/Sub topic `sifter-gmail` and push subscription `sifter-gmail-push` | Gmail publishes new-mail notifications to the topic; the subscription delivers them to the service within seconds. |
| Cloud Scheduler job `sifter-daily` | Calls the service once a day to renew each mailbox's Gmail watch (watches expire after 7 days) and catch up on anything missed. |

At personal volume all of this stays within Google Cloud's free tiers. A billing account must still be linked, so setting a small budget alert is a good idea.

## 1. Create the Google Cloud project

1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate), create a project (for example `sifter-prod`). Put it under your Workspace organization if you have one.
2. [Link a billing account](https://console.cloud.google.com/billing/linkedaccount) to the project.
3. Optional but recommended: create a [budget alert](https://console.cloud.google.com/billing/budgets) of a few dollars a month.

## 2. Run the setup script

Open [Cloud Shell](https://shell.cloud.google.com) (it already has `gcloud` and PowerShell) and run:

```sh
git clone https://github.com/MarkMichaelis/Sifter.git
cd Sifter
pwsh ./infra/Setup-GoogleCloud.ps1 -ProjectId <your-project-id> -GitHubRepository MarkMichaelis/Sifter
```

The default region is `us-west1`; add `-Region <region>` to change it. The script is safe to run again.

It finishes by printing five GitHub variables, a client ID and a list of scopes. Keep that output for the next steps.

## 3. Add the GitHub repository variables

In GitHub, go to the repository's **Settings → Secrets and variables → Actions → Variables** and add the five variables the script printed:

- `GCP_PROJECT_ID`
- `GCP_REGION`
- `GCP_WIF_PROVIDER`
- `GCP_DEPLOY_SA`
- `GCP_RUNTIME_SA`

These are identifiers, not secrets. Until they exist, the Deploy workflow skips itself.

## 4. Deploy

Run the **Deploy** workflow from the repository's **Actions** tab (or merge anything to `main`). It builds the container, pushes it to Artifact Registry and deploys it to Cloud Run.

## 5. Connect notifications, the daily job and the accounts

Back in Cloud Shell:

```sh
pwsh ./infra/Setup-GoogleCloud.ps1 -ProjectId <your-project-id> -GitHubRepository MarkMichaelis/Sifter `
  -AfterDeploy -Accounts 'you@first-domain.example','you@second-domain.example'
```

This connects the Pub/Sub subscription and the Cloud Scheduler job to the service and sets the mailboxes Sifter manages. Run it again with a different `-Accounts` list whenever the accounts change.

## 6. Authorize Sifter in each Workspace domain

Each Workspace domain's admin does this once, in the [Admin console](https://admin.google.com):

1. Go to **Security → Access and data control → API controls → Manage Domain Wide Delegation**.
2. Click **Add new**.
3. Enter the **client ID** the script printed in step 2.
4. Enter these OAuth scopes, comma-separated:

   ```
   https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic,https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/drive.file
   ```

5. Click **Authorize**.

| Scope | Why Sifter needs it |
| --- | --- |
| `gmail.modify` | Read headers, apply labels, archive, mark read, move to Trash, and send previews and confirmations. Can't permanently delete. |
| `gmail.settings.basic` | Create, list and delete filters and labels. Can't set up forwarding. |
| `spreadsheets` | Write the rule log Sheet. |
| `drive.file` | Save filter backups, only in files Sifter itself creates. |

The admin can remove the entry at any time to cut off Sifter's access to that domain.

## 7. Check it's running

```sh
URL=$(gcloud run services describe sifter --region us-west1 --format 'value(status.url)')
curl -H "Authorization: Bearer $(gcloud auth print-identity-token)" "$URL/healthz"
```

A healthy service answers with `{"status":"ok",...}` and the number of configured accounts. Logs are under **Cloud Run → sifter → Logs**.

> Status: the service currently receives notifications and runs the daily job but doesn't process commands yet. Starting each mailbox's Gmail watch and handling commands come in the next phase 1 steps.
