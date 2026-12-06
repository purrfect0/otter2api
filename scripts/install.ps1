param(
    [switch]$Start,
    [switch]$Headless,
    [switch]$Login,
    [switch]$InstallOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root '.runtime'
$nodeVersion = '24.23.0'
$nodeHashes = @{
    X64   = '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
    Arm64 = 'aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348'
}
$architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
$nodeFolder = "node-v$nodeVersion-win-$($architecture.ToLowerInvariant())"
$portableNode = Join-Path $runtime "$nodeFolder\node.exe"

function Get-NpmCli([string]$Node) {
    Join-Path (Split-Path -Parent $Node) 'node_modules\npm\bin\npm-cli.js'
}

function Find-Node {
    $systemNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    foreach ($candidate in @($portableNode, $systemNode.Source)) {
        if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        if (!(Test-Path -LiteralPath (Get-NpmCli $candidate) -PathType Leaf)) { continue }
        try {
            $version = & $candidate -p 'process.versions.node'
        } catch {
            continue
        }
        if ($LASTEXITCODE -eq 0 -and $version -match '^\d+\.\d+\.\d+$' -and [version]$version -ge [version]'22.1.0') {
            return $candidate
        }
    }
}

function Install-Node {
    if (!$nodeHashes.ContainsKey($architecture)) {
        throw 'Automatic Node.js installation requires Windows x64 or ARM64. Install Node.js 22.1+ with npm and run Install.cmd again.'
    }
    Write-Host "Downloading Node.js $nodeVersion LTS ($architecture)..."
    $staging = Join-Path $runtime ('node-download-' + [guid]::NewGuid().ToString('N'))
    $archive = Join-Path $staging "$nodeFolder.zip"
    [IO.Directory]::CreateDirectory($staging) | Out-Null
    try {
        $ProgressPreference = 'SilentlyContinue'
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$nodeVersion/$nodeFolder.zip" -OutFile $archive -TimeoutSec 180
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $nodeHashes[$architecture]) {
            throw 'The Node.js download failed SHA-256 verification. Run Install.cmd again.'
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $staging)
        $extracted = Join-Path $staging $nodeFolder
        $extractedNode = Join-Path $extracted 'node.exe'
        if (!(Test-Path -LiteralPath $extractedNode -PathType Leaf) -or !(Test-Path -LiteralPath (Get-NpmCli $extractedNode) -PathType Leaf)) {
            throw 'Node.js or npm is missing from the extracted archive.'
        }
        & $extractedNode --version
        if ($LASTEXITCODE -ne 0) { throw 'The downloaded Node.js could not start.' }

        $destination = Join-Path $runtime $nodeFolder
        # A previous incomplete extraction can be replaced now that its replacement is ready.
        if (Test-Path -LiteralPath $destination) {
            Move-Item -LiteralPath $destination -Destination (Join-Path $staging 'previous')
        }
        [IO.Directory]::Move($extracted, $destination)
    } finally {
        Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Show-CodexConfig([string]$Node, [string]$Server) {
    $command = ConvertTo-Json -Compress -InputObject ($Node.Replace('\', '/'))
    $argument = ConvertTo-Json -Compress -InputObject ($Server.Replace('\', '/'))
    Write-Host 'If using Codex, add these lines in its MCP settings:'
    Write-Host '[mcp_servers.otter2api]'
    Write-Host "command = $command"
    Write-Host "args = [$argument]"
}

function Connect-Codex([string]$Node, [string]$Server) {
    $prefix = @()
    $codex = (Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (!$codex -and $env:LOCALAPPDATA) {
        $desktopCli = Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin\codex.exe'
        if (Test-Path -LiteralPath $desktopCli -PathType Leaf) { $codex = $desktopCli }
    }
    if (!$codex) {
        $shim = (Get-Command codex.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if ($shim) {
            $npmCli = Join-Path (Split-Path -Parent $shim) 'node_modules\@openai\codex\bin\codex.js'
            if (Test-Path -LiteralPath $npmCli -PathType Leaf) {
                $codex = $Node
                $prefix = @($npmCli)
            }
        }
    }
    if (!$codex) {
        Write-Warning 'Codex CLI was not found.'
        Show-CodexConfig $Node $Server
        return
    }
    $current = & $codex @prefix mcp list --json 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the Codex MCP server list.' }
    $entries = ConvertFrom-Json -InputObject ($current -join [Environment]::NewLine)
    $existing = $entries | Where-Object { $_.name -eq 'otter2api' }
    if ($existing) {
        if ($existing.transport.command -eq $Node -and @($existing.transport.args).Count -eq 1 -and $existing.transport.args[0] -eq $Server) {
            if ($existing.enabled -eq $false) {
                Write-Warning 'otter2api is configured but disabled. Enable it in the Codex MCP settings.'
            } else {
                Write-Host 'Codex already configured.'
            }
        } else {
            Write-Warning 'Codex already has an otter2api entry. Review it before changing installations.'
            Show-CodexConfig $Node $Server
        }
        return
    }
    & $codex @prefix mcp add otter2api -- $Node $Server
    if ($LASTEXITCODE -ne 0) { throw 'Codex could not add the MCP server.' }
    Write-Host 'Open a new Codex chat to load the MCP server.'
}

function Get-GatewayStatus([string]$Node) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $Node 'src/ask.mjs' --status 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            return ($out -join [Environment]::NewLine)
        }
    } finally {
        $ErrorActionPreference = $previous
    }
    return $null
}

function Ensure-HeadlessBrowser([string]$Node) {
    & $Node 'src/browser.mjs' --check-chromium
    if ($LASTEXITCODE -eq 0) { return }
    $lockPath = Join-Path $runtime 'install.lock'
    try {
        $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch {
        throw "Could not lock $lockPath. Close any other installer window and retry."
    }
    try {
        & $Node 'src/browser.mjs' --check-chromium
        if ($LASTEXITCODE -eq 0) { return }
        Write-Host 'Downloading Chromium for headless mode...'
        & $Node 'node_modules\playwright-core\cli.js' install chromium --no-shell --no-remove
        if ($LASTEXITCODE -ne 0) {
            throw 'Could not download Chromium for headless mode. Run Start-Headless.cmd again.'
        }
        & $Node 'src/browser.mjs' --check-chromium
        if ($LASTEXITCODE -ne 0) {
            throw 'Chromium for headless mode could not be verified after installation.'
        }
    } finally {
        $lock.Dispose()
    }
}

Push-Location -LiteralPath $root
try {
    if ($Start -and ($Headless -or $Login)) {
        throw 'Choose either -Start or -Headless.'
    }
    if (!$Start -and !$Headless -and !$Login) {
        [IO.Directory]::CreateDirectory($runtime) | Out-Null
        $lockPath = Join-Path $runtime 'install.lock'
        try {
            $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
        } catch {
            throw "Could not lock $lockPath. Close any other installer window and retry."
        }
        try {
            $node = Find-Node
            if (!$node) {
                Install-Node
                $node = $portableNode
            }
            Write-Host "Using Node.js from $node"
            & $node (Get-NpmCli $node) ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
            if ($LASTEXITCODE -ne 0) { throw 'Could not install Otter2API dependencies.' }
            & $node 'src/setup.mjs'
            if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the browser extension.' }
        } finally {
            $lock.Dispose()
        }

        if ($InstallOnly) { return }
        Write-Host ''
        Write-Host 'Configure an MCP client: 1 = Codex, 2 = Antigravity, 3 = both, Enter = skip'
        do {
            $selection = ([string](Read-Host 'Choice')).Trim()
        } until ($selection -in '', '1', '2', '3')
        $server = Join-Path $root 'src\mcp.mjs'
        if ($selection -in '1', '3') {
            try {
                Connect-Codex $node $server
            } catch {
                Write-Warning 'Could not configure Codex. Check the existing MCP settings.'
                Show-CodexConfig $node $server
            }
            try {
                & $node 'scripts/connect-antigravity.mjs' --codex-skill
                if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not install the otter2api skill for Codex.' }
            } catch {
                Write-Warning 'Could not install the otter2api skill for Codex.'
            }
        }
        if ($selection -in '2', '3') {
            & $node 'scripts/connect-antigravity.mjs'
        }

        $extension = Join-Path $runtime 'extension'
        Write-Host ''
        try {
            Set-Clipboard -Value $extension
            Write-Host 'Extension folder copied to the clipboard:'
        } catch {
            Write-Host 'Extension folder:'
        }
        Write-Host $extension
        Write-Host 'Sign in on otter.ai. In the same Chromium profile, open chrome://extensions,'
        Write-Host 'turn on Developer mode, select Load unpacked, and paste the folder above.'
        Write-Host 'Or close this window after setup and run Start-Headless.cmd to use a dedicated background Chromium without visible tabs.'
    } elseif ($Headless -or $Login) {
        $node = Find-Node
        if (!$node -or !(Test-Path -LiteralPath (Join-Path $runtime 'settings.json') -PathType Leaf)) {
            throw 'Run Install.cmd first.'
        }
        if (!(Test-Path -LiteralPath (Join-Path $root 'node_modules\playwright-core\cli.js') -PathType Leaf)) {
            throw 'Headless browser dependencies are missing. Close any running Otter2API window and run Install.cmd again.'
        }
        Ensure-HeadlessBrowser $node
        $profileDir = Join-Path $runtime 'otter-browser-profile'
        if ($Login -or !(Test-Path -LiteralPath $profileDir -PathType Container)) {
            Write-Host 'Opening Chromium for Otter sign-in. Sign in to Otter, check that Work mode is available (on a brand-new account without chat history, send one quick Work message if needed), then close that window.'
            & $node 'src/browser.mjs' login
            if ($LASTEXITCODE -ne 0) { throw 'Otter sign-in window exited with an error.' }
            if ($Login) {
                Write-Host 'Sign-in window closed. Run Start-Headless.cmd to start headless mode.'
                return
            }
        }
        $statusJson = Get-GatewayStatus $node
        $serverProcess = $null
        try {
            if ($statusJson) {
                $health = ConvertFrom-Json -InputObject $statusJson
                if ($health.browser_connected) {
                    throw 'Another Otter2API worker is connected. Disable the extension in your regular browser or close the other headless window first.'
                }
                Write-Host 'Using the running Otter2API gateway.'
            } else {
                Write-Host 'Starting Otter2API gateway and headless Chromium. Keep this window open.'
                $serverProcess = Start-Process -FilePath $node -ArgumentList @('src/server.mjs') -WorkingDirectory $root -NoNewWindow -PassThru
                for ($i = 0; $i -lt 40; $i++) {
                    if ($serverProcess.HasExited) { break }
                    $statusJson = Get-GatewayStatus $node
                    if ($statusJson) { break }
                    Start-Sleep -Milliseconds 250
                }
                if (!$statusJson) {
                    throw 'The Otter2API gateway could not start. Check if another copy is already using the port.'
                }
            }
            & $node 'src/browser.mjs' headless
            if ($LASTEXITCODE -ne 0) { throw 'Headless Chromium stopped with an error. Read the message above.' }
        } finally {
            if ($serverProcess -and !$serverProcess.HasExited) {
                Stop-Process -Id $serverProcess.Id -Force -ErrorAction SilentlyContinue
            }
        }
        return
    } else {
        $node = Find-Node
    }
    if (!$node -or !(Test-Path -LiteralPath (Join-Path $runtime 'settings.json') -PathType Leaf)) {
        throw 'Run Install.cmd first.'
    }
    Write-Host 'Starting Otter2API. Keep this window open.'
    & $node 'src/server.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'The gateway stopped with an error. Read the message above.' }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    Pop-Location
}
