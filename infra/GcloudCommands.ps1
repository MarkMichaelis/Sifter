# gcloud helpers for Setup-GoogleCloud.ps1. Dot-source it after setting $ProjectId.

# Seconds to wait before each retry of a concurrent IAM policy change.
$script:GcloudRetryDelaysSeconds = @(2, 4, 8, 16, 32)

# Runs gcloud against $ProjectId and returns its standard output; throws on failure.
# A project's IAM policy can change between gcloud's read and its write (Google
# grants roles to new service agents in the background just after APIs are
# enabled), and gcloud then fails with a conflict. That failure is retried with
# back-off, since a binding command is safe to repeat; any other failure isn't.
function Invoke-Gcloud {
    param([Parameter(ValueFromRemainingArguments)] [string[]] $Arguments)
    $attempt = 0
    while ($true) {
        Write-Verbose "gcloud $($Arguments -join ' ')"
        $output = & gcloud @Arguments --project $ProjectId --quiet 2>&1
        if ($LASTEXITCODE -eq 0) {
            # Return standard output only; gcloud writes progress and warnings to standard error.
            return ($output | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n"
        }
        $text = $output -join "`n"
        $isPolicyConflict = $text -match 'concurrent policy changes|ETag .* did not match'
        if (-not $isPolicyConflict -or $attempt -ge $script:GcloudRetryDelaysSeconds.Count) {
            throw "gcloud $($Arguments -join ' ') failed:`n$text"
        }
        $delay = $script:GcloudRetryDelaysSeconds[$attempt]
        $attempt++
        Write-Host "  The IAM policy changed while gcloud was updating it; trying again in $delay s..."
        Start-Sleep -Seconds $delay
    }
}

# True when the resource exists, false when gcloud reports it doesn't; any
# other failure (authentication, permissions) stops the script.
function Test-Gcloud {
    param([Parameter(ValueFromRemainingArguments)] [string[]] $Arguments)
    $output = & gcloud @Arguments --project $ProjectId --quiet 2>&1
    if ($LASTEXITCODE -eq 0) { return $true }
    $text = $output -join "`n"
    if ($text -match 'NOT_FOUND|not found|does not exist|was not found|Cannot find') { return $false }
    throw "gcloud $($Arguments -join ' ') failed:`n$text"
}

# Creates a Firestore database in Native mode, or checks the one the project has by that name.
# A project can hold an older database in Datastore mode, which the service can't use.
function Initialize-FirestoreDatabase {
    param([Parameter(Mandatory)] [string] $Location, [string] $Database = '(default)')
    if (-not (Test-Gcloud firestore databases describe --database $Database)) {
        Invoke-Gcloud firestore databases create --database $Database --location $Location --type firestore-native | Out-Null
        return
    }
    $type = (Invoke-Gcloud firestore databases describe --database $Database --format 'value(type)').Trim()
    if ($type -ne 'FIRESTORE_NATIVE') {
        throw "The project '$ProjectId' has a Firestore database '$Database' of type '$type', but Sifter needs Native mode (FIRESTORE_NATIVE). " +
            "If the database is empty, change it with: gcloud firestore databases update --database='$Database' --type=firestore-native --project $ProjectId. " +
            'Otherwise, use another project for Sifter. Then run this script again.'
    }
}
