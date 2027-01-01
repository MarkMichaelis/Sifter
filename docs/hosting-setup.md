# Hosting setup

Sifter runs as one private Google Cloud Run service that serves every configured Google Workspace account. A small public one can sit beside it, where people connect their own mailbox by signing in with Google, and another lets AI apps use Sifter. This guide sets it up from scratch. Most of it is one script, run twice.

Nothing here is tied to particular domains: the accounts Sifter manages are configuration, in a settings file kept in Secret Manager, set in step 5 and changeable at any time.

## What gets created

| Resource | Purpose |
| --- | --- |
| Cloud Run service `sifter` | The service. Private: only the `sifter-invoker` account can call it. Scales to zero when idle. |
| Cloud Run service `sifter-mcp` | Optional (step 8). The public address where AI apps such as Claude use Sifter, and where you confirm what they ask for. |
| Cloud Run service `sifter-connect` | Optional (step 7). The public pages where people sign in with Google. Made only once the sign-in settings exist. |
| Service account `sifter-runtime` | What the service runs as. Acts on Workspace mailboxes through domain-wide delegation, signing its own tokens, so no key file ever exists. `sifter-mcp` runs as it too, and nothing else does. |
| Service account `sifter-invoker` | What Pub/Sub and Cloud Scheduler use to call the service. It can call the service and nothing else. |
| Service account `sifter-connect` | What the public pages run as. It can encrypt a sign-in but not decrypt one, and reaches only the database `sifter-sign-in` and the secret `sifter-sign-in`. |
| Service account `sifter-deploy` | What GitHub Actions deploys as. It can deploy new revisions of Cloud Run services and push images to Sifter's image repository. It can't change who may call a service. |
| Workload Identity Federation pool `github` | Lets only workflows running on the `main` branch of this GitHub repository (pinned by its numeric ID) act as `sifter-deploy`, without a stored key. |
| Artifact Registry repository `sifter` | Holds the service's container images. Keeps the 10 newest and deletes images older than 30 days. |
| Pub/Sub topic `sifter-gmail` and push subscription `sifter-gmail-push` | Gmail publishes new-mail notifications to the topic; the subscription delivers them to the service within seconds. Failed deliveries are retried with back-off for up to a day. |
| Firestore database `(default)` (Native mode) | Holds each mailbox's history cursor and which messages are being or have been handled, shared by every instance of the service. `sifter-runtime` can read and write it. Records of handled messages are deleted automatically about 30 days later. It is created in the service's region, which must be a [Firestore location](https://cloud.google.com/firestore/docs/locations); a database can't be moved later. |
| Secret Manager secret `sifter-config` | The settings file: the accounts Sifter manages, their aliases and rules Sheets, and the AI model. The service reads it as `sifter-runtime`, the only service account granted access, and sees it as the file `/etc/sifter/config.json`. |
| Cloud KMS key `mailbox-tokens` (key ring `sifter`, location `global`) | Encrypts the stored sign-ins. Costs a few cents a month. |
| Firestore database `sifter-sign-in` (Native mode) | Holds each connected mailbox's encrypted sign-in and nothing else. |
| Secret Manager secret `sifter-sign-in` | The sign-in settings: the OAuth client and who may connect. Every service reads it. |
| Cloud Scheduler job `sifter-daily` | Calls the service once a day to renew each mailbox's Gmail watch (watches expire after 7 days) and catch up on anything missed. Retried up to 5 times if it fails. |

At personal volume all of this stays within Google Cloud's free tiers, apart from the key and possibly the second database, which cost cents a month. A billing account must still be linked, so setting a small budget alert is a good idea.

## Quick path: one line in Cloud Shell

After step 1, steps 2, 4 and 5 can run as one script. Open [Cloud Shell](https://shell.cloud.google.com) with the project selected (the prompt shows its ID), signed in as the Workspace mailbox Sifter will manage, and run:

```sh
curl -fsSL https://raw.githubusercontent.com/MarkMichaelis/Sifter/main/infra/bootstrap-cloudshell.sh -o ~/bootstrap.sh && bash ~/bootstrap.sh 2>&1 | tee ~/bootstrap.log
```

It installs PowerShell if needed (Cloud Shell's `pwsh` is only a stub that prints install advice), runs the setup script, builds and deploys the first revision from Cloud Shell, picks the first Gemini model that answers in the `global` location, adds a settings file for the signed-in account (no aliases) unless one exists already, runs the setup script again with `-AfterDeploy`, and checks `/health`. It uses region `us-west1` and this repository (`MarkMichaelis/Sifter`); for a fork or another region, follow steps 2 to 5 instead. It prints the client ID for step 6. It is safe to run again, and keeps an existing settings file. Then add the GitHub variables (step 3) so later merges to `main` deploy automatically, and do step 6.

## 1. Create the Google Cloud project

1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate), create a project (for example `sifter-prod`). Put it under your Workspace organization if you have one.
2. [Link a billing account](https://console.cloud.google.com/billing/linkedaccount) to the project.
3. Optional but recommended: create a [budget alert](https://console.cloud.google.com/billing/budgets) of a few dollars a month.

## 2. Run the setup script

Open [Cloud Shell](https://shell.cloud.google.com). It has `gcloud`, but PowerShell is no longer pre-installed. Install it first:

```sh
sudo apt-get update && sudo apt-get install -y wget
wget -q "https://packages.microsoft.com/config/ubuntu/$(. /etc/os-release && echo "$VERSION_ID")/packages-microsoft-prod.deb"
sudo dpkg -i packages-microsoft-prod.deb && rm packages-microsoft-prod.deb
sudo apt-get update && sudo apt-get install -y powershell
```

Check it with `pwsh --version`. Cloud Shell keeps your home folder between sessions, but not installed packages. In a later session, run these commands again before the script (step 5 runs it again). To install PowerShell automatically, put `#!/bin/sh` and then the same commands in `~/.customize_environment`. Cloud Shell runs that file in the background each time it starts a new machine, so it takes effect from the next start, and PowerShell appears a minute or so after the prompt. Wait until `pwsh --version` works before running the script.

Then run:

```sh
git clone https://github.com/MarkMichaelis/Sifter.git
cd Sifter
pwsh ./infra/Setup-GoogleCloud.ps1 -ProjectId <your-project-id> -GitHubRepository MarkMichaelis/Sifter
```

The default region is `us-west1`; add `-Region <region>` to change it. The script is safe to run again. On a project set up with its first version, it also takes back the invoker and token grants that version gave the runtime account.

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

Run the **CI** workflow from the repository's **Actions** tab on the `main` branch (or merge anything to `main`). When it passes, the **Deploy** workflow starts by itself. It builds the container from the commit CI tested, pushes it to Artifact Registry and releases it to Cloud Run. The workflow deploys only commits on `main`. Google Cloud refuses a sign-in from a workflow on any other branch.

Cloud Run starts each new version and asks it for `/health` before it sends any mail to it. If the version doesn't answer, the earlier one goes on, and the Deploy run fails and says so. To undo a version that deployed but works badly, revert its pull request. To try a failed Deploy run again, re-run it.

## 5. Add the settings file, then connect notifications and the daily job

Write the settings file, `sifter-config.json`, on your own machine or in Cloud Shell. Start from [`sifter-config.example.json`](sifter-config.example.json). Never commit it: it holds your addresses.

| Field | What it is |
| --- | --- |
| `projectId` | Your Google Cloud project ID. Firestore and Vertex AI are used there. |
| `firestoreDatabase` | Optional. The Firestore database ID; default `(default)`. |
| `ai` | `provider` (`gemini` or `claude`), the Vertex AI `model` ID, and its Vertex AI `location` (such as `us-central1`, or `global`). |
| `context` | Optional. What the AI is told about you: `accounts`, `organizations` (a name and its domains), `commonSenders` and `notes`. At most 8 KB. |
| `rewriteKey` | Optional. The key that rules which change what an email holds need, such as showing each Zillow home once. Make one with `openssl rand -base64 32`. Without it, no such rule can be turned on. Keep the same key: with another one, Sifter forgets which homes it showed. Add it only once the deployed version knows this field: an older version refuses a field it doesn't know and doesn't start. |
| `accounts` | One entry per Workspace mailbox: its `address`, any `aliases` whose `+sift` and `+sifter` addresses should also take commands (an address you only send commands from needs no entry: Sifter accepts each one Gmail lists as confirmed under "Send mail as"), optionally `pushover` (see the end of this row), and optionally `spreadsheetId`. Leave `spreadsheetId` out: Sifter makes a "Sifter rules" Sheet in the mailbox's Drive the first time it is needed and remembers it. Set it only to point Sifter back at a Sheet it made earlier. `pushover` is `{ "userKey": "...", "appToken": "..." }`: your Pushover user key, and the token of an application you create for Sifter at pushover.net. With it, Sifter pushes verification codes from that mailbox's new mail (add `"codes": false` to stop that). Add `"replies": true` to also get a note for each email Sifter puts in that inbox. The keys also let a rule push matching new mail ("push security alerts to my phone and delete them"), with no other setting. No address may contain `+`. |

Then, in Cloud Shell, from the `Sifter` folder (`cd ~/Sifter` in a new session), with PowerShell installed as in step 2:

```sh
gcloud secrets versions add sifter-config --project <your-project-id> --data-file=sifter-config.json
pwsh ./infra/Setup-GoogleCloud.ps1 -ProjectId <your-project-id> -GitHubRepository MarkMichaelis/Sifter -AfterDeploy
```

This mounts the settings file into the service and connects the Pub/Sub subscription and the Cloud Scheduler job to it. A settings file that isn't valid stops the service from starting, and the log says which field is wrong without quoting it. Without one, the service runs but manages no accounts.

To change the accounts or the model later, add a new version of the secret with the same `gcloud secrets versions add` command. Check it first: every new instance reads the newest version, so one that isn't valid stops the service until it is fixed.

A deployment set up before the settings file existed has no `sifter-config` secret: run the script once without `-AfterDeploy` to create it, then follow this step. Instances that start after that read it; Cloud Run scales to zero when idle, so that is usually within minutes, or run the CI workflow on `main`, which deploys when it passes, to apply it at once.

## 6. Authorize Sifter in each Workspace domain

Each Workspace domain's admin does this once, in the [Admin console](https://admin.google.com):

1. Go to **Security → Access and data control → API controls → Manage Domain Wide Delegation**.
2. Click **Add new**.
3. Enter the **client ID** the script printed in step 2.
4. Enter these OAuth scopes, comma-separated:

   ```
   https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic,https://www.googleapis.com/auth/drive.file
   ```

   To let Sifter add forwarding addresses for you, add this one too (see the table):

   ```
   https://www.googleapis.com/auth/gmail.settings.sharing
   ```

5. Click **Authorize**.

To add a scope later, choose **Edit** on the client ID's row, add it, and click **Authorize**. A change can take up to 24 hours.

| Scope | Why Sifter needs it |
| --- | --- |
| `gmail.modify` | Read headers, apply labels, archive, mark read, move to Trash, and send previews and confirmations. Can't permanently delete. |
| `gmail.settings.basic` | Create, list and delete filters and labels. It also covers reading the addresses the mailbox can send as, reading its forwarding addresses, and creating a filter that forwards to one already accepted there, which a forwarding rule does. It can't add a forwarding address. |
| `drive.file` | Create and update the rule log Sheet and the filter backups, limited to files Sifter itself creates. |
| `gmail.settings.sharing` (optional) | Add a forwarding address when you say yes to a rule that forwards to a new one, so Gmail emails it a link to confirm. Without it, you add the address in Gmail's settings yourself. |

> **Weigh `gmail.settings.sharing` first.** Google has no narrower scope for adding a forwarding address. This one also allows forwarding a whole mailbox and giving someone else access to it. Sifter asks for it in a separate token and uses it only to add an address you approved, but the permission itself is wider. Everything else works without it.

> **What domain-wide delegation covers.** Authorizing the client ID lets Sifter's runtime account act on **every mailbox in that domain**, not only the accounts listed in step 5. Sifter's code only touches the configured accounts, but the permission itself is domain-wide. That is fine for a domain where you are the only user. For a domain with other people's mailboxes, use sign-in with Google instead (step 7): it opens only the mailboxes whose owners signed in.

The admin can remove the entry at any time to cut off Sifter's access to that domain.

## 7. Optional: let people sign in with Google

With this, a person connects their own mailbox by signing in once, and no admin has to open a whole domain to Sifter. It works beside step 6: an account of the settings file keeps delegation until its owner signs in. Sifter can't add a forwarding address for a signed-in mailbox, because Google allows that only through delegation; its owner adds the address in Gmail's settings.

A project set up before this existed needs the script once more without `-AfterDeploy` first (step 2). It prints the `baseUrl` and the redirect URI used below.

1. **Consent screen.** In the Google Cloud console, under [Google Auth Platform](https://console.cloud.google.com/auth/branding), choose the user type **External**. Under **Data access**, add the scopes `openid`, `email`, `gmail.modify`, `gmail.settings.basic` and `drive.file`. Under **Audience**, add yourself as a test user: until step 5 below, only test users can sign in.
2. **OAuth client.** Under [Clients](https://console.cloud.google.com/auth/clients), create a client of type **Web application**, with the redirect URI the script printed. `gcloud` can't make one for an external app. Copy its secret at once: the console may not show it again.
3. **Settings.** Write `sifter-sign-in.json`, starting from [`sifter-sign-in.example.json`](sifter-sign-in.example.json). Never commit it.

   | Field | What it is |
   | --- | --- |
   | `projectId` | Your Google Cloud project ID. |
   | `clientId`, `clientSecret` | The OAuth client's. |
   | `baseUrl` | The address of the sign-in pages, without a slash at the end. |
   | `mcpBaseUrl` | Optional: the address of the MCP service (step 8). Leave the line out to go without. |
   | `allow` | Who may connect a mailbox: `addresses`, and `domains` whose every address may. Taking someone out stops Sifter for their mailbox, and the next daily job deletes their sign-in. |

4. **Turn it on.** In Cloud Shell, from the `Sifter` folder:

   ```sh
   gcloud secrets versions add sifter-sign-in --project <your-project-id> --data-file=sifter-sign-in.json
   pwsh ./infra/Setup-GoogleCloud.ps1 -ProjectId <your-project-id> -GitHubRepository MarkMichaelis/Sifter -AfterDeploy
   ```

   This gives the worker the settings and makes the public service `sifter-connect`. Then delete `sifter-sign-in.json`, which holds the client's secret. Later merges update both services. After a change to the settings, add a new version and run the second command again.
5. **Leave Testing.** Google's consent screen starts in **Testing**: only the test users you list can sign in, and each sign-in ends after 7 days. Don't connect a mailbox you rely on until then, because Sifter stops for it when the sign-in ends. To publish the app, Google wants a home page and a privacy page on a domain you own, which a `run.app` address isn't:
   1. Map a subdomain you own to `sifter-connect` (**Cloud Run → Domain mappings**, which Google offers in some regions only; `us-west1` is one), and add the DNS record it shows.
   2. Set `baseUrl` to `https://` and that subdomain, and add its `/oauth/callback` as a redirect URI of the client. Then add the settings as a new version and run the script again, as in step 4 above.
   3. Under **Branding**, add the domain under **Authorized domains**, the home page `https://<subdomain>/` and the privacy page `https://<subdomain>/privacy`.
   4. Under **Audience**, choose **Publish app**. It stays unverified, which Google limits to 100 people. Each sees a warning once; a Workspace admin can mark Sifter as trusted to remove it for their domain.

People then connect at `<baseUrl>/connect`, and can disconnect at `<baseUrl>/disconnect`.

## 8. Optional: use Sifter from Claude and other AI apps

Sifter can be a connector (an MCP server) for an AI app. The app can then list your rules, preview a change and ask for it. Sifter itself asks you to confirm each change on its own page before anything happens. It needs the consent screen, the OAuth client and the settings of step 7, also when you connect no mailbox there: signing in on these pages only shows Google who you are. A mailbox of the settings file works as it is.

A project set up before this existed needs the script once more without `-AfterDeploy` first (step 2). It prints the `mcpBaseUrl` and the second redirect URI.

1. Add that redirect URI (`<mcpBaseUrl>/google/callback`) to the OAuth client.
2. Add `mcpBaseUrl` to `sifter-sign-in.json`, add it as a new version, and run the script with `-AfterDeploy`, as in step 7. This makes the public service `sifter-mcp`. Later merges update it.
3. In Claude, open **Settings → Connectors → Add custom connector**, and enter `<mcpBaseUrl>/mcp`. In Claude Code, run `claude mcp add --transport http sifter <mcpBaseUrl>/mcp`, then `/mcp` to sign in.

While the consent screen is in **Testing**, only its test users can sign in. That is enough for a mailbox of the settings file. A mailbox connected in step 7 still loses its own sign-in after 7 days, and the apps' access ends with it.

To end an app's access, open `<mcpBaseUrl>/access`, or remove the connector in the app. An app that isn't used for 90 days loses it by itself. To turn all of this off, add a version of the settings without `mcpBaseUrl` and run the script with `-AfterDeploy`: it removes the service.

## 9. Check it's running

```sh
URL=$(gcloud run services describe sifter --region us-west1 --format 'value(status.url)')
curl -H "Authorization: Bearer $(gcloud auth print-identity-token)" "$URL/health"
```

A healthy service answers with `{"status":"ok",...}` and the number of configured accounts. Logs are under **Cloud Run → sifter → Logs**.

The daily job starts each mailbox's Gmail watch; until it first runs, notifications aren't sent. To start it at once, run the job from **Cloud Scheduler → sifter-daily → Force run**.

## 10. Optional: fill a test mailbox

To try Sifter on realistic mail without touching a real mailbox, use a new, empty Workspace account in an authorized domain, and add it to the settings file. Then run this in Cloud Shell, from the repository. It needs Node.js 22.18 or later, which runs TypeScript directly (check with `node --version`; if it is older, run `nvm install 22` first):

```sh
npm ci
node scripts/seed-test-mail.ts <your-project-id> <test-account>
```

It imports about 46 newsletters into the account's inbox, built from the anonymized header fixtures in `tests/fixtures/newsletter-headers`. They carry real List-ID, sender, group ("via") and DKIM result headers, and a placeholder body. The fixtures' owner and group addresses become the test account and `<test-account-name>-group@<its-domain>`. Nothing is sent or forwarded. Running it again imports only what is missing, and it refuses a mailbox that already holds more than a few dozen other messages.

It signs in as the mailbox through Sifter's own delegation, so your gcloud account needs to sign as `sifter-runtime` once:

```sh
gcloud iam service-accounts add-iam-policy-binding sifter-runtime@<your-project-id>.iam.gserviceaccount.com \
  --member user:<your-google-account> --role roles/iam.serviceAccountTokenCreator
```

The role can take a minute to apply. It lets you act as Sifter in every authorized mailbox, so remove it again when you're done testing (`remove-iam-policy-binding` with the same arguments).

## 11. Optional: run the live checks

To compare the AI models and test Gmail's `header:` search in filters on your own project, run this in Cloud Shell from the repository (Node.js 22.18 or later, and the Token Creator role from step 10):

```sh
npm ci && npm run typecheck
node scripts/live-checks.ts <your-project-id> <your-mailbox>
```

It runs about 30 sample commands (example senders only) on your configured AI model and on two Claude models, all on Vertex AI, then makes two temporary filters, sends two messages from the mailbox to itself (one carrying a test header) and checks which filter labelled which. It deletes the filters and labels, moves the two messages to Trash, and prints one report with no mail content, your mailbox or your project ID. The AI runs with a minimal context instead of your deployed one, so the report holds no personal details. A Claude model that your project hasn't enabled in Vertex AI's Model Garden shows up as errors in the report; nothing else fails.

