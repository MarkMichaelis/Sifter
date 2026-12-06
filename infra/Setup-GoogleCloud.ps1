#Requires -Version 7
<#
.SYNOPSIS
    Creates or updates the Google Cloud resources Sifter runs on.

.DESCRIPTION
    Idempotent: safe to run again at any time. Run it in Google Cloud Shell
    (which has gcloud and pwsh) or anywhere gcloud is signed in as a project owner.

    Run it twice:
      1. Before the first deploy: enables APIs and creates the service accounts,
         the Artifact Registry repository, the Pub/Sub topic, and keyless
         GitHub Actions access (Workload Identity Federation). It prints the
         GitHub repository variables to set.
      2. After the first deploy, with -AfterDeploy: connects Pub/Sub and Cloud
         Scheduler to the deployed Cloud Run service and sets the accounts.

    Nothing here is specific to any person or domain: the project, region,
    repository and mailboxes are all parameters.

.EXAMPLE
    ./infra/Setup-GoogleCloud.ps1 -ProjectId my-sifter -GitHubRepository me/Sifter

.EXAMPLE
    ./infra/Setup-GoogleCloud.ps1 -ProjectId my-sifter -GitHubRepository me/Sifter -AfterDeploy `
        -Accounts 'me@company-one.example','me@company-two.example'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ProjectId,
    [Parameter(Mandatory)] [ValidatePattern('^[^/\s]+/[^/\s]+$')] [string] $GitHubRepository,
    [string] $Region = 'us-west1',
    [string] $ServiceName = 'sifter',
    [switch] $AfterDeploy,
    [string[]] $Accounts = @(),
    [string] $DailySchedule = '17 5 * * *',
    [string] $TimeZone = 'Etc/UTC'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-Gcloud {
    param([Parameter(ValueFromRemainingArguments)] [string[]] $Arguments)
    Write-Verbose "gcloud $($Arguments -join ' ')"
    $output = & gcloud @Arguments --project $ProjectId --quiet 2>&1
    if ($LASTEXITCODE -ne 0) { throw "gcloud $($Arguments -join ' ') failed:`n$($output -join "`n")" }
    # Return standard output only; gcloud writes progress and warnings to standard error.
    ($output | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n"
}

function Test-Gcloud {
    param([Parameter(ValueFromRemainingArguments)] [string[]] $Arguments)
    & gcloud @Arguments --project $ProjectId --quiet *> $null
    $LASTEXITCODE -eq 0
}

$runtimeSa = "sifter-runtime@$ProjectId.iam.gserviceaccount.com"
$deploySa = "sifter-deploy@$ProjectId.iam.gserviceaccount.com"
$topic = 'sifter-gmail'
$subscription = 'sifter-gmail-push'
$schedulerJob = 'sifter-daily'
$registry = 'sifter'
$pool = 'github'
$provider = 'github-actions'
$projectNumber = (Invoke-Gcloud projects describe $ProjectId --format 'value(projectNumber)').Trim()

if (-not $AfterDeploy) {
    Write-Host 'Enabling APIs...'
    Invoke-Gcloud services enable run.googleapis.com artifactregistry.googleapis.com pubsub.googleapis.com `
        cloudscheduler.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com `
        gmail.googleapis.com sheets.googleapis.com drive.googleapis.com aiplatform.googleapis.com `
        secretmanager.googleapis.com | Out-Null

    Write-Host 'Creating service accounts...'
    foreach ($sa in @(
            @{ Id = 'sifter-runtime'; Name = 'Sifter runtime (Cloud Run, Gmail delegation)' },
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

    Write-Host 'Creating the Artifact Registry repository...'
    if (-not (Test-Gcloud artifacts repositories describe $registry --location $Region)) {
        Invoke-Gcloud artifacts repositories create $registry --repository-format docker --location $Region `
            --description 'Sifter container images' | Out-Null
    }

    Write-Host 'Creating the Pub/Sub topic for Gmail notifications...'
    if (-not (Test-Gcloud pubsub topics describe $topic)) {
        Invoke-Gcloud pubsub topics create $topic | Out-Null
    }
    # Gmail publishes push notifications as this Google-owned account.
    Invoke-Gcloud pubsub topics add-iam-policy-binding $topic `
        --member 'serviceAccount:gmail-api-push@system.gserviceaccount.com' --role roles/pubsub.publisher | Out-Null

    Write-Host 'Setting up keyless GitHub Actions access...'
    if (-not (Test-Gcloud iam workload-identity-pools describe $pool --location global)) {
        Invoke-Gcloud iam workload-identity-pools create $pool --location global --display-name 'GitHub' | Out-Null
    }
    if (-not (Test-Gcloud iam workload-identity-pools providers describe $provider --location global --workload-identity-pool $pool)) {
        Invoke-Gcloud iam workload-identity-pools providers create-oidc $provider --location global `
            --workload-identity-pool $pool --display-name 'GitHub Actions' `
            --issuer-uri 'https://token.actions.githubusercontent.com' `
            --attribute-mapping 'google.subject=assertion.sub,attribute.repository=assertion.repository' `
            --attribute-condition "assertion.repository == '$GitHubRepository'" | Out-Null
    }
    $principal = "principalSet://iam.googleapis.com/projects/$projectNumber/locations/global/workloadIdentityPools/$pool/attribute.repository/$GitHubRepository"
    Invoke-Gcloud iam service-accounts add-iam-policy-binding $deploySa `
        --member $principal --role roles/iam.workloadIdentityUser | Out-Null
    foreach ($role in 'roles/run.admin', 'roles/artifactregistry.writer') {
        Invoke-Gcloud projects add-iam-policy-binding $ProjectId `
            --member "serviceAccount:$deploySa" --role $role --condition None | Out-Null
    }
    # The deploy account may run the service as the runtime account, nothing more.
    Invoke-Gcloud iam service-accounts add-iam-policy-binding $runtimeSa `
        --member "serviceAccount:$deploySa" --role roles/iam.serviceAccountUser | Out-Null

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
    Write-Host '  Scopes:    https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic,https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/drive.file'
    return
}

# --- After the first deploy ---
$url = (Invoke-Gcloud run services describe $ServiceName --region $Region --format 'value(status.url)').Trim()
if (-not $url) { throw "Cloud Run service '$ServiceName' isn't deployed in $Region yet. Run the Deploy workflow first." }

# Pub/Sub and Cloud Scheduler call the private service as the runtime account.
Invoke-Gcloud run services add-iam-policy-binding $ServiceName --region $Region `
    --member "serviceAccount:$runtimeSa" --role roles/run.invoker | Out-Null
# Pub/Sub's own agent mints the OIDC tokens for authenticated push.
Invoke-Gcloud iam service-accounts add-iam-policy-binding $runtimeSa `
    --member "serviceAccount:service-$projectNumber@gcp-sa-pubsub.iam.gserviceaccount.com" `
    --role roles/iam.serviceAccountTokenCreator | Out-Null

Write-Host 'Connecting the Gmail notification topic to the service...'
$pushArgs = @('--push-endpoint', "$url/pubsub/gmail", '--push-auth-service-account', $runtimeSa, '--ack-deadline', '60')
if (Test-Gcloud pubsub subscriptions describe $subscription) {
    Invoke-Gcloud pubsub subscriptions update $subscription @pushArgs | Out-Null
}
else {
    Invoke-Gcloud pubsub subscriptions create $subscription --topic $topic @pushArgs | Out-Null
}

Write-Host 'Scheduling the daily watch renewal and catch-up...'
$jobArgs = @('--location', $Region, '--schedule', $DailySchedule, '--time-zone', $TimeZone, '--uri', "$url/jobs/daily",
    '--http-method', 'POST', '--oidc-service-account-email', $runtimeSa, '--oidc-token-audience', $url)
if (Test-Gcloud scheduler jobs describe $schedulerJob --location $Region) {
    Invoke-Gcloud scheduler jobs update http $schedulerJob @jobArgs | Out-Null
}
else {
    Invoke-Gcloud scheduler jobs create http $schedulerJob @jobArgs | Out-Null
}

if ($Accounts.Count -gt 0) {
    Write-Host 'Setting the managed accounts...'
    $list = ($Accounts | ForEach-Object { $_.Trim().ToLowerInvariant() }) -join ','
    # ^;^ switches gcloud's list delimiter so the commas inside the value aren't split.
    Invoke-Gcloud run services update $ServiceName --region $Region --update-env-vars "^;^SIFTER_ACCOUNTS=$list" | Out-Null
}

Write-Host "Done. Service: $url" -ForegroundColor Green
