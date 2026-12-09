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
