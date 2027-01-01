#Requires -Version 7.2
<#
.SYNOPSIS
    Creates or updates the Google Cloud resources Sifter runs on.

.DESCRIPTION
    Idempotent: safe to run again at any time. Run it in Google Cloud Shell
    (which has gcloud; install pwsh first, see docs/hosting-setup.md) or anywhere gcloud is signed in as a project owner.

    Run it twice:
      1. Before the first deploy: enables APIs and creates the service accounts,
         the Firestore database, the Artifact Registry repository, the Pub/Sub topic, and keyless
         GitHub Actions access (Workload Identity Federation). It prints the
         GitHub repository variables to set.
      2. After the first deploy, with -AfterDeploy: connects Pub/Sub and Cloud
         Scheduler to the deployed Cloud Run service and mounts the settings file.
         When the sign-in settings exist too, it also mounts those and creates the
         public service where people sign in with Google. When those settings name
         the MCP service's address (mcpBaseUrl), it creates that public service as well.

    The accounts Sifter manages and its AI model are in a settings file kept in
    Secret Manager (secret 'sifter-config'; see docs/hosting-setup.md). Add a
    version of it before the second run: it is mounted into the service then.

    The sign-in settings are optional. They are in the secret 'sifter-sign-in'
    (see docs/hosting-setup.md); run this again with -AfterDeploy after adding them.

    Nothing here is specific to any person or domain: the project, region,
    repository and mailboxes are all parameters.

.EXAMPLE
    ./infra/Setup-GoogleCloud.ps1 -ProjectId my-sifter -GitHubRepository me/Sifter

.EXAMPLE
    ./infra/Setup-GoogleCloud.ps1 -ProjectId my-sifter -GitHubRepository me/Sifter -AfterDeploy
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ProjectId,
    [Parameter(Mandatory)] [ValidatePattern('^[^/\s]+/[^/\s]+$')] [string] $GitHubRepository,
    [string] $Region = 'us-west1',
    [string] $ServiceName = 'sifter',
    [switch] $AfterDeploy,
    [string] $DailySchedule = '17 5 * * *',
    [string] $TimeZone = 'Etc/UTC'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'GcloudCommands.ps1')

$runtimeSa = "sifter-runtime@$ProjectId.iam.gserviceaccount.com"
$deploySa = "sifter-deploy@$ProjectId.iam.gserviceaccount.com"
$invokerSa = "sifter-invoker@$ProjectId.iam.gserviceaccount.com"
$connectSa = "sifter-connect@$ProjectId.iam.gserviceaccount.com"
$topic = 'sifter-gmail'
$subscription = 'sifter-gmail-push'
$schedulerJob = 'sifter-daily'
$configSecret = 'sifter-config'
$signInSecret = 'sifter-sign-in'
# The names in packages/service/src: tokenKey.ts, mailboxStore.ts and signInConfig.ts.
$keyRing = 'sifter'
$tokenKey = 'mailbox-tokens'
$signInDatabase = 'sifter-sign-in'
$connectService = 'sifter-connect'
$mcpService = 'sifter-mcp'
$registry = 'sifter'
$pool = 'github'
$provider = 'github-actions'
$projectNumber = (Invoke-Gcloud projects describe $ProjectId --format 'value(projectNumber)').Trim()
# Cloud Run gives each service this address, known before the service exists.
$connectUrl = "https://$connectService-$projectNumber.$Region.run.app"
$mcpUrl = "https://$mcpService-$projectNumber.$Region.run.app"

if (-not $AfterDeploy) {
    Write-Host 'Enabling APIs...'
    Invoke-Gcloud services enable run.googleapis.com artifactregistry.googleapis.com pubsub.googleapis.com `
        cloudscheduler.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com `
        gmail.googleapis.com sheets.googleapis.com drive.googleapis.com aiplatform.googleapis.com `
        secretmanager.googleapis.com firestore.googleapis.com cloudkms.googleapis.com | Out-Null

    Write-Host 'Creating service accounts...'
    foreach ($sa in @(
            @{ Id = 'sifter-runtime'; Name = 'Sifter runtime (Cloud Run, Gmail delegation)' },
            @{ Id = 'sifter-invoker'; Name = 'Sifter invoker (Pub/Sub push and Cloud Scheduler)' },
            @{ Id = 'sifter-connect'; Name = 'Sifter connect (the public sign-in pages)' },
            @{ Id = 'sifter-deploy'; Name = 'Sifter deploy (GitHub Actions)' })) {
        if (-not (Test-Gcloud iam service-accounts describe "$($sa.Id)@$ProjectId.iam.gserviceaccount.com")) {
            Invoke-Gcloud iam service-accounts create $sa.Id --display-name $sa.Name | Out-Null
        }
    }

    # The runtime account signs its own JWTs for Gmail domain-wide delegation,
    # so no service account key is ever created or stored.
    Invoke-Gcloud iam service-accounts add-iam-policy-binding $runtimeSa `
        --member "serviceAccount:$runtimeSa" --role roles/iam.serviceAccountTokenCreator | Out-Null
    Invoke-Gcloud projects add-iam-policy-binding $ProjectId `
        --member "serviceAccount:$runtimeSa" --role roles/aiplatform.user --condition None | Out-Null

    Write-Host 'Creating the secret for the settings file...'
    # It holds the owner's addresses, so it lives in Secret Manager and only the runtime account reads it.
    if (-not (Test-Gcloud secrets describe $configSecret)) {
        Invoke-Gcloud secrets create $configSecret --replication-policy automatic | Out-Null
    }
    Invoke-Gcloud secrets add-iam-policy-binding $configSecret `
        --member "serviceAccount:$runtimeSa" --role roles/secretmanager.secretAccessor | Out-Null

    Write-Host 'Creating the Firestore database for processing state...'
    # Native mode, in the service's region (which must be a Firestore location; it can't be changed later). The history cursors and message
    # claims live here, shared by every instance (packages/service/src/firestoreStore.ts).
    Initialize-FirestoreDatabase -Location $Region
    Invoke-Gcloud projects add-iam-policy-binding $ProjectId `
        --member "serviceAccount:$runtimeSa" --role roles/datastore.user --condition None | Out-Null
    # Firestore deletes a record after its expireAt time, usually within a day: a message 30 days after
    # it was handled, a pending change or import plan 30 days after it expired (applied ones have no expireAt),
    # a rewritten email's plan after 90 days, and an item a rewrite rule remembers after 365. What the MCP
    # service remembers goes when it ends: an hour for a sign-in or a confirmation, 90 days for an unused app.
    $ttlFields = Invoke-Gcloud firestore fields ttls list --format 'value(name)'
    foreach ($group in 'messages', 'changes', 'importPlans', 'rewritePlans', 'rewriteSeen',
        'mcpSessions', 'mcpCodes', 'mcpGrants', 'mcpConfirmations') {
        if ($ttlFields -notmatch "collectionGroups/$group/fields/expireAt") {
            Invoke-Gcloud firestore fields ttls update expireAt --collection-group $group --enable-ttl --async | Out-Null
        }
    }
    # A change, an import plan or a rewrite plan is stored as one JSON string that is never queried: don't index it.
    foreach ($group in 'changes', 'importPlans', 'rewritePlans') {
        Invoke-Gcloud firestore indexes fields update json --collection-group $group --disable-indexes --async | Out-Null
    }

    Write-Host 'Creating what signing in with Google needs...'
    # The public service may only encrypt a sign-in, and only the worker may decrypt it.
    if (-not (Test-Gcloud kms keyrings describe $keyRing --location global)) {
        Invoke-Gcloud kms keyrings create $keyRing --location global | Out-Null
    }
    if (-not (Test-Gcloud kms keys describe $tokenKey --keyring $keyRing --location global)) {
        Invoke-Gcloud kms keys create $tokenKey --keyring $keyRing --location global --purpose encryption | Out-Null
    }
    Invoke-Gcloud kms keys add-iam-policy-binding $tokenKey --keyring $keyRing --location global `
        --member "serviceAccount:$connectSa" --role roles/cloudkms.cryptoKeyEncrypter | Out-Null
    Invoke-Gcloud kms keys add-iam-policy-binding $tokenKey --keyring $keyRing --location global `
        --member "serviceAccount:$runtimeSa" --role roles/cloudkms.cryptoKeyDecrypter | Out-Null
    # A database of its own, because access can be limited by database: the public service reaches no other data.
    Initialize-FirestoreDatabase -Location $Region -Database $signInDatabase
    Invoke-Gcloud projects add-iam-policy-binding $ProjectId --member "serviceAccount:$connectSa" --role roles/datastore.user `
        --condition "expression=resource.name=='projects/$ProjectId/databases/$signInDatabase',title=sign-in-database-only" | Out-Null
    # It holds the OAuth client's secret and who may connect.
    if (-not (Test-Gcloud secrets describe $signInSecret)) {
        Invoke-Gcloud secrets create $signInSecret --replication-policy automatic | Out-Null
    }
    foreach ($sa in $connectSa, $runtimeSa) {
        Invoke-Gcloud secrets add-iam-policy-binding $signInSecret `
            --member "serviceAccount:$sa" --role roles/secretmanager.secretAccessor | Out-Null
    }

    Write-Host 'Creating the Artifact Registry repository...'
    if (-not (Test-Gcloud artifacts repositories describe $registry --location $Region)) {
        Invoke-Gcloud artifacts repositories create $registry --repository-format docker --location $Region `
            --description 'Sifter container images' | Out-Null
    }
    # Keep the 10 newest images and delete anything older than 30 days, so storage stays in the free tier.
    $policyFile = New-TemporaryFile
    @'
[
  { "name": "keep-recent", "action": { "type": "Keep" }, "mostRecentVersions": { "keepCount": 10 } },
  { "name": "delete-old", "action": { "type": "Delete" }, "condition": { "tagState": "any", "olderThan": "30d" } }
]
'@ | Set-Content -Path $policyFile -Encoding utf8
    try {
        Invoke-Gcloud artifacts repositories set-cleanup-policies $registry --location $Region --policy $policyFile | Out-Null
    }
    finally { Remove-Item $policyFile -ErrorAction SilentlyContinue }

    Write-Host 'Creating the Pub/Sub topic for Gmail notifications...'
    if (-not (Test-Gcloud pubsub topics describe $topic)) {
        Invoke-Gcloud pubsub topics create $topic | Out-Null
    }
    # Gmail publishes push notifications as this Google-owned account.
    Invoke-Gcloud pubsub topics add-iam-policy-binding $topic `
        --member 'serviceAccount:gmail-api-push@system.gserviceaccount.com' --role roles/pubsub.publisher | Out-Null

    Write-Host 'Setting up keyless GitHub Actions access...'
    # Pin the repository by its numeric ID (a deleted name can be re-registered by
    # someone else) and allow only workflows running on the main branch.
    $repositoryId = (Invoke-RestMethod -Uri "https://api.github.com/repos/$GitHubRepository" -Headers @{ 'User-Agent' = 'sifter-setup' }).id
    if (-not $repositoryId) { throw "Couldn't look up the GitHub repository ID for $GitHubRepository." }
    $mapping = 'google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.ref=assertion.ref'
    $condition = "assertion.repository_id == '$repositoryId' && assertion.ref == 'refs/heads/main'"
    if (-not (Test-Gcloud iam workload-identity-pools describe $pool --location global)) {
        Invoke-Gcloud iam workload-identity-pools create $pool --location global --display-name 'GitHub' | Out-Null
    }
    if (Test-Gcloud iam workload-identity-pools providers describe $provider --location global --workload-identity-pool $pool) {
        Invoke-Gcloud iam workload-identity-pools providers update-oidc $provider --location global `
            --workload-identity-pool $pool --attribute-mapping $mapping --attribute-condition $condition | Out-Null
    }
    else {
        Invoke-Gcloud iam workload-identity-pools providers create-oidc $provider --location global `
            --workload-identity-pool $pool --display-name 'GitHub Actions' `
            --issuer-uri 'https://token.actions.githubusercontent.com' `
            --attribute-mapping $mapping --attribute-condition $condition | Out-Null
    }
    $principal = "principalSet://iam.googleapis.com/projects/$projectNumber/locations/global/workloadIdentityPools/$pool/attribute.repository_id/$repositoryId"
    Invoke-Gcloud iam service-accounts add-iam-policy-binding $deploySa `
        --member $principal --role roles/iam.workloadIdentityUser | Out-Null
    # run.developer can deploy revisions but can't change who may call the service.
    Invoke-Gcloud projects add-iam-policy-binding $ProjectId `
        --member "serviceAccount:$deploySa" --role roles/run.developer --condition None | Out-Null
    # Image pushes are limited to Sifter's own repository.
    Invoke-Gcloud artifacts repositories add-iam-policy-binding $registry --location $Region `
        --member "serviceAccount:$deploySa" --role roles/artifactregistry.writer | Out-Null
    # The deploy account may run each service as that service's own account, nothing more.
    foreach ($sa in $runtimeSa, $connectSa) {
        Invoke-Gcloud iam service-accounts add-iam-policy-binding $sa `
            --member "serviceAccount:$deploySa" --role roles/iam.serviceAccountUser | Out-Null
    }

    $runtimeClientId = (Invoke-Gcloud iam service-accounts describe $runtimeSa --format 'value(oauth2ClientId)').Trim()

    Write-Host ''
    Write-Host 'Done. Set these GitHub repository variables (Settings > Secrets and variables > Actions > Variables):' -ForegroundColor Green
    Write-Host "  GCP_PROJECT_ID   = $ProjectId"
    Write-Host "  GCP_REGION       = $Region"
    Write-Host "  GCP_WIF_PROVIDER = projects/$projectNumber/locations/global/workloadIdentityPools/$pool/providers/$provider"
    Write-Host "  GCP_DEPLOY_SA    = $deploySa"
    Write-Host "  GCP_RUNTIME_SA   = $runtimeSa"
    Write-Host ''
    Write-Host 'For domain-wide delegation, each Workspace admin authorizes this client ID (see docs/hosting-setup.md):' -ForegroundColor Green
    Write-Host "  Client ID: $runtimeClientId"
    Write-Host '  Scopes:    https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic,https://www.googleapis.com/auth/drive.file'
    Write-Host '  Optional:  https://www.googleapis.com/auth/gmail.settings.sharing (lets Sifter add forwarding addresses; see the guide first)'
    Write-Host ''
    Write-Host 'To let people sign in with Google (optional; see docs/hosting-setup.md), the sign-in settings and the OAuth client need:' -ForegroundColor Green
    Write-Host "  baseUrl:      $connectUrl"
    Write-Host "  Redirect URI: $connectUrl/oauth/callback"
    Write-Host 'To let AI apps such as Claude use Sifter through MCP too (optional), they also need:' -ForegroundColor Green
    Write-Host "  mcpBaseUrl:   $mcpUrl"
    Write-Host "  Redirect URI: $mcpUrl/google/callback"
    return
}

# --- After the first deploy ---
if (-not (Test-Gcloud run services describe $ServiceName --region $Region)) {
    throw "Cloud Run service '$ServiceName' isn't deployed in $Region yet. Run the CI workflow on main first; it deploys when it passes."
}
$url = (Invoke-Gcloud run services describe $ServiceName --region $Region --format 'value(status.url)').Trim()

# Pub/Sub and Cloud Scheduler call the private service as a dedicated invoker
# account that can do nothing else, never as the mailbox-capable runtime account.
Invoke-Gcloud run services add-iam-policy-binding $ServiceName --region $Region `
    --member "serviceAccount:$invokerSa" --role roles/run.invoker | Out-Null
# Pub/Sub's own agent mints the OIDC tokens for authenticated push, as the invoker account.
Invoke-Gcloud iam service-accounts add-iam-policy-binding $invokerSa `
    --member "serviceAccount:service-$projectNumber@gcp-sa-pubsub.iam.gserviceaccount.com" `
    --role roles/iam.serviceAccountTokenCreator | Out-Null

Write-Host 'Connecting the Gmail notification topic to the service...'
# Never expire the subscription when mail is quiet; back off between retries and
# drop undeliverable notifications after a day (the daily catch-up covers them).
$pushArgs = @('--push-endpoint', "$url/pubsub/gmail", '--push-auth-service-account', $invokerSa, '--ack-deadline', '60',
    '--expiration-period', 'never', '--min-retry-delay', '10s', '--max-retry-delay', '600s',
    '--message-retention-duration', '1d')
if (Test-Gcloud pubsub subscriptions describe $subscription) {
    Invoke-Gcloud pubsub subscriptions update $subscription @pushArgs | Out-Null
}
else {
    Invoke-Gcloud pubsub subscriptions create $subscription --topic $topic @pushArgs | Out-Null
}

Write-Host 'Scheduling the daily watch renewal and catch-up...'
$jobArgs = @('--location', $Region, '--schedule', $DailySchedule, '--time-zone', $TimeZone, '--uri', "$url/jobs/daily",
    '--http-method', 'POST', '--oidc-service-account-email', $invokerSa, '--oidc-token-audience', $url,
    '--attempt-deadline', '300s', '--max-retry-attempts', '5', '--min-backoff', '60s', '--max-backoff', '900s')
if (Test-Gcloud scheduler jobs describe $schedulerJob --location $Region) {
    Invoke-Gcloud scheduler jobs update http $schedulerJob @jobArgs | Out-Null
}
else {
    Invoke-Gcloud scheduler jobs create http $schedulerJob @jobArgs | Out-Null
}

# The first version of this script used the runtime account for these calls; now that push and the daily job
# call as the invoker account, take back what it was given, if it was.
if (Test-Gcloud run services remove-iam-policy-binding $ServiceName --region $Region `
        --member "serviceAccount:$runtimeSa" --role roles/run.invoker) {
    Write-Host 'Removed the runtime account''s old invoker grant.'
}
if (Test-Gcloud iam service-accounts remove-iam-policy-binding $runtimeSa `
        --member "serviceAccount:service-$projectNumber@gcp-sa-pubsub.iam.gserviceaccount.com" `
        --role roles/iam.serviceAccountTokenCreator) {
    Write-Host 'Removed Pub/Sub''s old token grant on the runtime account.'
}

Write-Host 'Mounting the settings file...'
if (-not (Test-Gcloud secrets describe $configSecret)) {
    throw "The secret '$configSecret' doesn't exist. Run this script once without -AfterDeploy to create it."
}
$versions = Invoke-Gcloud secrets versions list $configSecret --filter 'state=ENABLED' --format 'value(name)'
if ($versions) {
    # A fixed path (packages/service/src/config.ts), replacing the first version's SIFTER_ACCOUNTS variable.
    Invoke-Gcloud run services update $ServiceName --region $Region `
        --update-secrets "/etc/sifter/config.json=${configSecret}:latest" --remove-env-vars SIFTER_ACCOUNTS | Out-Null
}
else {
    Write-Warning "The secret '$configSecret' has no version yet, so Sifter manages no accounts. Add the settings file (docs/hosting-setup.md, step 5) and run this again."
}

if (-not (Test-Gcloud secrets describe $signInSecret)) {
    # A project set up before sign-in existed; everything else above still works there.
    Write-Host "Sign-in with Google is off: this project has no secret '$signInSecret'. To use it, run this script once without -AfterDeploy (docs/hosting-setup.md, step 7)."
}
elseif (Invoke-Gcloud secrets versions list $signInSecret --filter 'state=ENABLED' --format 'value(name)') {
    Write-Host 'Turning on sign-in with Google...'
    $signInMount = "/etc/sifter-sign-in/config.json=${signInSecret}:latest"
    # A worker that can't read the sign-ins doesn't start, and then the earlier revision goes on.
    Invoke-Gcloud run services update $ServiceName --region $Region --update-secrets $signInMount | Out-Null
    $image = (Invoke-Gcloud run services describe $ServiceName --region $Region --format 'value(spec.template.spec.containers[0].image)').Trim()
    # Public, as a sign-in page has to be. Turning the invoker check off works where the organization
    # forbids access for allUsers. Later releases change only its image (infra/release.sh).
    Invoke-Gcloud run deploy $connectService --region $Region --image $image --service-account $connectSa `
        --command node --args packages/service/dist/connect.js --no-invoker-iam-check --set-secrets $signInMount `
        --min-instances 0 --max-instances 2 --memory 512Mi --timeout 60 `
        --startup-probe 'httpGet.path=/health,httpGet.port=8080,periodSeconds=1,timeoutSeconds=1,failureThreshold=240' | Out-Null
    Write-Host "  Sign-in pages: $connectUrl"

    # Read into memory only, to see whether it names the MCP service; it also holds the OAuth client's secret.
    $signInSettings = Invoke-Gcloud secrets versions access latest --secret $signInSecret | ConvertFrom-Json
    if ($signInSettings.PSObject.Properties['mcpBaseUrl']) {
        Write-Host 'Turning on the MCP service...'
        # It reaches mailboxes, so it runs as the worker's account. Public, because apps call it from anywhere:
        # every call needs a token that the mailbox's owner allowed.
        Invoke-Gcloud run deploy $mcpService --region $Region --image $image --service-account $runtimeSa `
            --command node --args packages/service/dist/mcp.js --no-invoker-iam-check `
            --set-secrets "/etc/sifter/config.json=${configSecret}:latest,$signInMount" `
            --min-instances 0 --max-instances 2 --memory 512Mi --timeout 300 `
            --startup-probe 'httpGet.path=/health,httpGet.port=8080,periodSeconds=1,timeoutSeconds=1,failureThreshold=240' | Out-Null
        Write-Host "  MCP address: $($signInSettings.mcpBaseUrl)/mcp"
        if ($signInSettings.mcpBaseUrl -ne $mcpUrl) {
            Write-Host "  That isn't the service's own address, $mcpUrl. It works only when your own domain leads to the service." -ForegroundColor Yellow
        }
    }
    else {
        # Without its address it can't start, so one made earlier would only fail every later release. It stores nothing itself.
        if (Test-Gcloud run services describe $mcpService --region $Region) {
            Invoke-Gcloud run services delete $mcpService --region $Region | Out-Null
            Write-Host 'Removed the MCP service made earlier.'
        }
        Write-Host "The MCP service is off: the sign-in settings have no mcpBaseUrl (docs/hosting-setup.md, step 8)."
    }
}
else {
    Write-Host "Sign-in with Google is off: the secret '$signInSecret' has no version (docs/hosting-setup.md, step 7)."
}

Write-Host "Done. Service: $url" -ForegroundColor Green
