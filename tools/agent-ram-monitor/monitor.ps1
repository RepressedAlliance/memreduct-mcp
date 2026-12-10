# Records how much memory AI agents (Claude, Codex and everything they start) hold over
# time, and every Mem Reduct clean with what it gave back. Only process names and memory
# figures are recorded: no command lines, window titles, paths or conversation content.
#
# Runs as one long-lived process (started at logon by the scheduled task from
# Install-Monitor.ps1, which also restarts it within 5 minutes if it ever stops).
# Data goes to %USERPROFILE%\.memreduct-mcp\monitor as daily JSON Lines files.
param(
  [int]$SampleSeconds = 60,
  [int]$PollSeconds = 3,
  # Not under AppData: Windows redirects AppData writes from processes that run inside a
  # Store (MSIX) app's package, such as tools started by the Claude desktop app.
  [string]$DataDir = (Join-Path $env:USERPROFILE '.memreduct-mcp\monitor'),
  # Optional: another tool's record of its own hotkey cleans (a JSON file it rewrites on
  # every clean), so those cleans are attributed to it instead of "user or other program".
  [string]$OtherToolStateFile = '',
  [string]$OtherToolName = 'other tool',
  # Idle release: when nobody has touched the keyboard or mouse for IdleMinutes, the CPU is
  # mostly idle and available RAM is under IdleAvailPct, press Mem Reduct's clean hotkey once.
  # High memory use while you work is fine; memory held while you are away is what to free.
  [switch]$NoIdleRelease,
  [int]$IdleMinutes = 10,
  [int]$IdleAvailPct = 25,
  [int]$IdleCpuPct = 25,
  [int]$IdleQuietMinutes = 30  # no idle release within this long after any clean
)
$ErrorActionPreference = 'Stop'
$Version = 2
$FollowUpMinutes = 2, 5, 15

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$errorLog = Join-Path $DataDir 'errors.log'
function Write-ErrorLog([string]$Message) {
  try { Add-Content -LiteralPath $errorLog -Value "$((Get-Date).ToString('o')) $Message" -Encoding utf8 } catch { }
}

# One monitor per user session, however it was started.
$mutex = [System.Threading.Mutex]::new($false, 'Local\memreduct-agent-ram-monitor')
try { if (-not $mutex.WaitOne(0)) { exit 0 } } catch [System.Threading.AbandonedMutexException] { }

function Append-Record([string]$Kind, [hashtable]$Record) {
  $Record.t = (Get-Date).ToString('o')
  $Record.kind = $Kind
  $prefix = 'events'; if ($Kind -eq 'sample') { $prefix = 'samples' }
  $file = Join-Path $DataDir ("{0}-{1}.jsonl" -f $prefix, (Get-Date).ToString('yyyy-MM-dd'))
  [IO.File]::AppendAllText($file, ($Record | ConvertTo-Json -Compress -Depth 5) + "`n", $utf8)
}
$utf8 = [Text.UTF8Encoding]::new($false)

# --- Memory sampling ---------------------------------------------------------------
$memCounters = @{
  available = [System.Diagnostics.PerformanceCounter]::new('Memory', 'Available MBytes')
  committed = [System.Diagnostics.PerformanceCounter]::new('Memory', 'Committed Bytes')
  limit     = [System.Diagnostics.PerformanceCounter]::new('Memory', 'Commit Limit')
  nonpaged  = [System.Diagnostics.PerformanceCounter]::new('Memory', 'Pool Nonpaged Bytes')
  paged     = [System.Diagnostics.PerformanceCounter]::new('Memory', 'Pool Paged Bytes')
  cache     = [System.Diagnostics.PerformanceCounter]::new('Memory', 'Cache Bytes')
}
$totalMB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1MB)

function Get-SystemMemory {
  [ordered]@{
    availableMB = [int]$memCounters.available.NextValue()
    committedMB = [math]::Round($memCounters.committed.NextValue() / 1MB)
    commitLimitMB = [math]::Round($memCounters.limit.NextValue() / 1MB)
    poolNonpagedMB = [math]::Round($memCounters.nonpaged.NextValue() / 1MB)
    poolPagedMB = [math]::Round($memCounters.paged.NextValue() / 1MB)
    cacheMB = [math]::Round($memCounters.cache.NextValue() / 1MB)
  }
}

# Each process belongs to the agent its oldest claude/codex ancestor (or itself) names.
# A parent counts only if it was created before the child, so reused PIDs don't link
# unrelated processes.
$agentNames = @{ 'claude.exe' = 'claude'; 'codex.exe' = 'codex' }
function Get-AgentMemory {
  $procs = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, WorkingSetSize, PrivatePageCount, CreationDate
  $byId = @{}
  foreach ($p in $procs) { $byId[[int]$p.ProcessId] = $p }
  $groups = [ordered]@{
    claude = [ordered]@{ processes = 0; workingSetMB = 0.0; privateMB = 0.0 }
    codex  = [ordered]@{ processes = 0; workingSetMB = 0.0; privateMB = 0.0 }
  }
  foreach ($p in $procs) {
    $owner = $null
    $cur = $p
    for ($depth = 0; $cur -and $depth -lt 64; $depth++) {
      $name = $agentNames[$cur.Name.ToLowerInvariant()]
      if ($name) { $owner = $name }
      $parent = $byId[[int]$cur.ParentProcessId]
      if (-not $parent -or $parent.ProcessId -eq $cur.ProcessId -or
          ($parent.CreationDate -and $cur.CreationDate -and $parent.CreationDate -gt $cur.CreationDate)) { break }
      $cur = $parent
    }
    if ($owner) {
      $g = $groups[$owner]
      $g.processes++
      $g.workingSetMB += $p.WorkingSetSize / 1MB
      $g.privateMB += $p.PrivatePageCount / 1MB
    }
  }
  foreach ($g in $groups.Values) {
    $g.workingSetMB = [math]::Round($g.workingSetMB)
    $g.privateMB = [math]::Round($g.privateMB)
  }
  $all = ($procs | Measure-Object WorkingSetSize -Sum).Sum
  [ordered]@{
    agents = $groups
    allProcessesWorkingSetMB = [math]::Round($all / 1MB)
    memreductRunning = [bool]($procs | Where-Object { $_.Name -ieq 'memreduct.exe' })
  }
}

function Get-FullSample {
  $s = Get-SystemMemory
  $a = Get-AgentMemory
  foreach ($k in $a.Keys) { $s[$k] = $a[$k] }
  $s
}

# --- Clean detection ---------------------------------------------------------------
# Mem Reduct appends one UTF-16LE line per clean to memreduct_debug.log when
# "Log cleaning results into a debug log" is on, e.g.
# "Info","3/11/2026 8:00:42 PM","Cleanup (Auto)","0x00000000","5.60 GB","3.5.2",...
# Without the log, a changed StatisticLastReduct in memreduct.ini still marks a clean.
$mrDir = Join-Path $env:APPDATA 'Henry++\Mem Reduct'
$iniPath = Join-Path $mrDir 'memreduct.ini'
$logPath = Join-Path $mrDir 'memreduct_debug.log'
$mcpState = Join-Path ([IO.Path]::GetTempPath()) 'memreduct-mcp-state.json'
$mcpState2 = Join-Path $env:LOCALAPPDATA 'Temp\memreduct-mcp-state.json'

function Read-Utf16([string]$Path) {
  $fs = [IO.FileStream]::new($Path, 'Open', 'Read', 'ReadWrite, Delete')
  try {
    $buf = [byte[]]::new($fs.Length); $read = 0
    while ($read -lt $buf.Length) { $n = $fs.Read($buf, $read, $buf.Length - $read); if ($n -le 0) { break }; $read += $n }
  } finally { $fs.Dispose() }
  $start = 0; if ($read -ge 2 -and $buf[0] -eq 0xFF -and $buf[1] -eq 0xFE) { $start = 2 }
  [Text.Encoding]::Unicode.GetString($buf, $start, $read - $start)
}

function Get-LastReduct {
  if (-not (Test-Path -LiteralPath $iniPath)) { return $null }
  $m = [regex]::Match((Read-Utf16 $iniPath), '(?m)^StatisticLastReduct=(\d+)')
  if ($m.Success) { [long]$m.Groups[1].Value } else { $null }
}

# Only the end of the log: it grows to megabytes, and it is read every few seconds.
function Read-Utf16Tail([string]$Path, [int]$Bytes = 131072) {
  $fs = [IO.FileStream]::new($Path, 'Open', 'Read', 'ReadWrite, Delete')
  try {
    $start = [math]::Max(0, $fs.Length - $Bytes); $start -= $start % 2
    [void]$fs.Seek($start, 'Begin')
    $buf = [byte[]]::new($fs.Length - $start); $read = 0
    while ($read -lt $buf.Length) { $n = $fs.Read($buf, $read, $buf.Length - $read); if ($n -le 0) { break }; $read += $n }
  } finally { $fs.Dispose() }
  $text = [Text.Encoding]::Unicode.GetString($buf, 0, $read)
  if ($start -gt 0) { $text = $text.Substring([math]::Max(0, $text.IndexOf("`n") + 1)) }  # drop the cut first line
  $text
}

function Get-CleanLines {
  if (-not (Test-Path -LiteralPath $logPath)) { return @() }
  # Complete lines only: a line Mem Reduct is still writing would end without its quote.
  @((Read-Utf16Tail $logPath) -split "`r?`n" | Where-Object { $_ -like '"Info",*Cleanup (*"' })
}

# --- Idle release ------------------------------------------------------------------
$memreductStateFile = Join-Path (Split-Path $DataDir) 'state.json'

function Get-HotkeyKeys {
  $ini = Read-Utf16 $iniPath
  if ($ini -notmatch '(?m)^HotkeyCleanEnable=true') { return $null }
  $m = [regex]::Match($ini, '(?m)^HotkeyClean=(\d+)')
  $v = 0x0270; if ($m.Success) { $v = [int]$m.Groups[1].Value }
  $vk = $v -band 0xFF; $f = ($v -shr 8) -band 0xFF
  $key = $null
  if ($vk -ge 0x70 -and $vk -le 0x87) { $key = '{F' + ($vk - 0x6F) + '}' }
  elseif (($vk -ge 0x30 -and $vk -le 0x39) -or ($vk -ge 0x41 -and $vk -le 0x5A)) { $key = ([string][char]$vk).ToLower() }
  if (-not $key) { return $null }
  $s = ''; if ($f -band 2) { $s += '^' }; if ($f -band 4) { $s += '%' }; if ($f -band 1) { $s += '+' }
  $s + $key
}

# Same state file memreduct-mcp uses, so its cooldown applies and the clean is attributed.
function Set-PressState([string]$By, [int]$BeforeMB) {
  $state = @{}
  try {
    $old = Get-Content -LiteralPath $memreductStateFile -Raw | ConvertFrom-Json
    foreach ($p in $old.PSObject.Properties) { $state[$p.Name] = $p.Value }
  } catch { }
  $ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $state.pressAt = $ms; $state.by = $By; $state.lastClean = $ms; $state.beforeMB = $BeforeMB
  [IO.File]::WriteAllText($memreductStateFile, ($state | ConvertTo-Json -Depth 6 -Compress), $utf8)
}

$idleRelease = -not $NoIdleRelease
$idlePress = $null
$idleBackoffUntil = [datetime]::MinValue
$cpuHistory = [System.Collections.Generic.List[double]]::new()
if ($idleRelease) {
  try {
    Add-Type -Namespace MemReductMonitor -Name Input -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
public static double IdleSeconds() {
  LASTINPUTINFO i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i);
  if (!GetLastInputInfo(ref i)) return 0;
  return unchecked((uint)Environment.TickCount - i.dwTime) / 1000.0;
}
'@
    Add-Type -AssemblyName System.Windows.Forms
    $cpuCounter = [System.Diagnostics.PerformanceCounter]::new('Processor', '% Processor Time', '_Total')
    [void]$cpuCounter.NextValue()
  } catch {
    $idleRelease = $false
    Write-ErrorLog "idle release disabled: $($_.Exception.Message)"
  }
}

function Invoke-IdleRelease($sample) {
  $idleSec = [MemReductMonitor.Input]::IdleSeconds()
  $cpu = 100; if ($cpuHistory.Count -ge 2) { $cpu = ($cpuHistory | Measure-Object -Average).Average }
  $availPct = 100 * $sample.availableMB / $totalMB
  if ($idleSec -lt $IdleMinutes * 60 -or $cpu -ge $IdleCpuPct -or $availPct -ge $IdleAvailPct) { return }
  if ($script:idlePress -or (Get-Date) -lt $script:idleBackoffUntil) { return }
  $last = Get-LastReduct
  if ($last -and ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $last) -lt $IdleQuietMinutes * 60) { return }
  $keys = Get-HotkeyKeys
  if (-not $keys) { return }
  Set-PressState 'idle-release' $sample.availableMB
  $sent = $true
  try { [System.Windows.Forms.SendKeys]::SendWait($keys) } catch { $sent = $false }  # fails on a locked screen
  $script:idlePress = @{ at = Get-Date; beforeMB = $sample.availableMB; reduct = $last; fallbackTried = -not $sent; resolvedAt = $null; afterMB = $null }
  Append-Record 'monitor' @{ event = 'idle-release'; idleSeconds = [int]$idleSec; cpuPct = [math]::Round($cpu); availableMB = $sample.availableMB; sent = $sent }
  if (-not $sent) { Invoke-IdleFallback }
}

# A locked screen blocks key presses; resource-care's on-demand task cleans without them.
function Invoke-IdleFallback {
  $task = Get-ScheduledTask -TaskName 'ResourceCare-MemReduct-Clean' -ErrorAction SilentlyContinue
  if (-not $task) { return }
  Set-PressState 'idle-release' $script:idlePress.beforeMB
  Start-ScheduledTask -TaskName 'ResourceCare-MemReduct-Clean'
  $script:idlePress.fallbackTried = $true
  $script:idlePress.at = Get-Date
  Append-Record 'monitor' @{ event = 'idle-release-fallback' }
}

# Each poll: did Mem Reduct clean, and five minutes later, did the freed memory stay free?
function Update-IdleRelease($availableMB) {
  $p = $script:idlePress
  if (-not $p) { return }
  $age = ((Get-Date) - $p.at).TotalSeconds
  if (-not $p.resolvedAt) {
    if ((Get-LastReduct) -ne $p.reduct) { $p.resolvedAt = Get-Date; $p.afterMB = $availableMB; return }
    if ($age -lt 60) { return }
    if (-not $p.fallbackTried) { Invoke-IdleFallback; return }
    Append-Record 'monitor' @{ event = 'idle-release-unconfirmed' }
    $script:idleBackoffUntil = (Get-Date).AddMinutes(60); $script:idlePress = $null
    return
  }
  if (((Get-Date) - $p.resolvedAt).TotalMinutes -lt 5) { return }
  $gained = $p.afterMB - $p.beforeMB; $kept = $availableMB - $p.beforeMB
  $held = $gained -le 0 -or $kept -ge 0.3 * $gained
  Append-Record 'monitor' @{ event = 'idle-release-result'; beforeMB = $p.beforeMB; afterMB = $p.afterMB; after5MinMB = $availableMB; held = $held }
  if (-not $held) { $script:idleBackoffUntil = (Get-Date).AddMinutes(120) }
  $script:idlePress = $null
}

# Which tool pressed the hotkey: memreduct-mcp records its last clean in a state file
# (as may another tool); a record written within a minute of the clean names the source.
function Get-HotkeySource {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  # memreduct-mcp 0.2 and later: one state file, naming who asked (the agent or a hook).
  try {
    $state = Get-Content -LiteralPath (Join-Path (Split-Path $DataDir) 'state.json') -Raw | ConvertFrom-Json
    if ($state.pressAt -and [math]::Abs($now - $state.pressAt) -lt 60000) { return "memreduct-mcp ($($state.by))" }
  } catch { }
  # Agents that are Store (MSIX) apps, such as the Claude and Codex desktop apps, may have
  # their MCP servers' temp files redirected into the app's package folder.
  $packaged = @(Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'Packages\*\LocalCache\Local\Temp\memreduct-mcp-state.json') -ErrorAction SilentlyContinue | ForEach-Object FullName)
  foreach ($path in @($mcpState, $mcpState2) + $packaged | Select-Object -Unique) {
    try {
      $ms = (Get-Content -LiteralPath $path -Raw | ConvertFrom-Json).lastClean
      if ($ms -and [math]::Abs($now - $ms) -lt 60000) { return 'memreduct-mcp' }
    } catch { }
  }
  try {
    if ($OtherToolStateFile -and (Test-Path -LiteralPath $OtherToolStateFile) -and
        ((Get-Date) - (Get-Item -LiteralPath $OtherToolStateFile).LastWriteTime).TotalSeconds -lt 60) { return $OtherToolName }
  } catch { }
  'hotkey (user or other program)'
}

function Get-CleanEvent([string]$Line) {
  $f = $Line.Trim('"') -split '","'
  $reason = ($f[2] -replace '^Cleanup \((.*)\)$', '$1')
  $source = "Mem Reduct ($reason)"
  if ($reason -eq 'Hotkey') { $source = Get-HotkeySource }
  [ordered]@{
    memreductTime = $f[1]
    trigger = $reason
    source = $source
    memreductReported = $f[4]
  }
}

# --- Main loop ---------------------------------------------------------------------
$pendingPath = Join-Path $DataDir 'pending-followups.json'
$pending = [System.Collections.Generic.List[object]]::new()
if (Test-Path -LiteralPath $pendingPath) {
  try { foreach ($p in (Get-Content -LiteralPath $pendingPath -Raw | ConvertFrom-Json)) { $pending.Add($p) } } catch { Write-ErrorLog "pending file unreadable: $_" }
}
function Save-Pending {
  $json = '[' + (($pending | ForEach-Object { $_ | ConvertTo-Json -Compress }) -join ',') + ']'
  [IO.File]::WriteAllText($pendingPath, $json, $utf8)
}

$started = Get-Date
$lastSample = [datetime]::MinValue
$BeforeMarginSeconds = 10
$fullHistory = [System.Collections.Generic.List[object]]::new()
$quickHistory = [System.Collections.Generic.List[object]]::new()
$lastPollAt = Get-Date
$lastReduct = Get-LastReduct
$lastCleanLine = Get-CleanLines | Select-Object -Last 1
$errorCount = 0
Append-Record 'monitor' @{ event = 'start'; version = $Version; pid = $PID; sampleSeconds = $SampleSeconds }

$stopRequest = Join-Path $DataDir 'stop-request'
while ($true) {
  # Uninstall-Monitor.ps1 and tests ask the monitor to exit this way, since the process a
  # scheduled task starts can't always be ended from another program's context.
  if (Test-Path -LiteralPath $stopRequest) {
    Remove-Item -LiteralPath $stopRequest -ErrorAction SilentlyContinue
    Append-Record 'monitor' @{ event = 'stop-request' }
    break
  }
  try {
    $now = Get-Date
    # A long gap between polls means the PC slept or hibernated; record it so reports
    # show the hole instead of drawing a line across it.
    if (($now - $lastPollAt).TotalSeconds -gt [math]::Max(120, $PollSeconds * 20)) {
      Append-Record 'monitor' @{ event = 'resume'; gapSeconds = [int]($now - $lastPollAt).TotalSeconds }
    }
    $lastPollAt = $now

    # Clean detection every few seconds, so the "before" figures are close to the clean.
    $reduct = Get-LastReduct
    # New lines are the ones after the last line already seen. If that line is gone (log
    # trimmed), skip rather than count the whole log again: counting by line totals did that
    # whenever a half-written line made the total dip, and inflated busy days twofold.
    $lines = Get-CleanLines
    $newLines = @()
    if ($lines.Count -gt 0) {
      $seen = -1
      if ($lastCleanLine) { for ($i = $lines.Count - 1; $i -ge 0; $i--) { if ($lines[$i] -eq $lastCleanLine) { $seen = $i; break } } }
      if ($seen -ge 0) { $newLines = @($lines | Select-Object -Skip ($seen + 1)) }
      elseif (-not $lastCleanLine) { $newLines = @($lines | Select-Object -Last 1) }
      $lastCleanLine = $lines[-1]
    }
    if ($newLines.Count -eq 0 -and $reduct -and $reduct -ne $lastReduct) {
      # Clean without a log line (result log off): record it with what we know.
      $newLines = @('"Info","","Cleanup (unknown)","","",""')
    }
    if ($reduct) { $lastReduct = $reduct }
    $quick = Get-SystemMemory
    if ($idleRelease) { Update-IdleRelease $quick.availableMB }
    $quickHistory.Add([pscustomobject]@{ at = Get-Date; mem = $quick })
    while ($quickHistory.Count -gt 0 -and ((Get-Date) - $quickHistory[0].at).TotalSeconds -gt 300) { $quickHistory.RemoveAt(0) }
    if ($newLines.Count -gt 0) {
      $after = Get-FullSample
      # Mem Reduct logs a clean when it has finished, and a clean takes a few seconds, so
      # "before" is the newest reading taken at least $BeforeMarginSeconds earlier.
      $cutoff = (Get-Date).AddSeconds(-$BeforeMarginSeconds)
      $beforeFull = $fullHistory | Where-Object { $_.at -le $cutoff } | Select-Object -Last 1
      $beforeQuick = $quickHistory | Where-Object { $_.at -le $cutoff } | Select-Object -Last 1
      foreach ($line in $newLines) {
        $ev = Get-CleanEvent $line
        $id = [guid]::NewGuid().ToString('n').Substring(0, 12)
        $rec = @{
          id = $id
          memreductTime = $ev.memreductTime
          trigger = $ev.trigger
          source = $ev.source
          memreductReported = $ev.memreductReported
          before = $null; beforeAgeSeconds = $null; beforeSystem = $null; beforeSystemAgeSeconds = $null
          after = $after
        }
        if ($beforeFull) { $rec.before = $beforeFull.sample; $rec.beforeAgeSeconds = [int]((Get-Date) - $beforeFull.at).TotalSeconds }
        if ($beforeQuick) { $rec.beforeSystem = $beforeQuick.mem; $rec.beforeSystemAgeSeconds = [int]((Get-Date) - $beforeQuick.at).TotalSeconds }
        Append-Record 'clean' $rec
        foreach ($m in $FollowUpMinutes) { $pending.Add([pscustomobject]@{ id = $id; minutes = $m; due = (Get-Date).AddMinutes($m).ToString('o') }) }
      }
      Save-Pending
    }

    # Follow-ups: how much of the freed memory is still free after 2, 5 and 15 minutes.
    $due = @($pending | Where-Object { [datetime]$_.due -le (Get-Date) })
    if ($due.Count -gt 0) {
      $s = Get-FullSample
      foreach ($d in $due) {
        Append-Record 'followup' @{ cleanId = $d.id; minutes = $d.minutes; lateSeconds = [int]((Get-Date) - [datetime]$d.due).TotalSeconds; sample = $s }
        [void]$pending.Remove($d)
      }
      Save-Pending
    }

    if (((Get-Date) - $lastSample).TotalSeconds -ge $SampleSeconds) {
      $lastSample = Get-Date
      $full = Get-FullSample
      $fullHistory.Add([pscustomobject]@{ at = $lastSample; sample = $full })
      while ($fullHistory.Count -gt 5) { $fullHistory.RemoveAt(0) }
      $sampleRecord = @{ sample = $full }
      if ($idleRelease) {
        $cpuHistory.Add([double]$cpuCounter.NextValue())  # average since the previous sample
        while ($cpuHistory.Count -gt 2) { $cpuHistory.RemoveAt(0) }
        $sampleRecord.cpuPct = [math]::Round($cpuHistory[-1])
        $sampleRecord.userIdleSeconds = [int][MemReductMonitor.Input]::IdleSeconds()
      }
      Append-Record 'sample' $sampleRecord
      if ($idleRelease) { Invoke-IdleRelease $full }
      $self = Get-Process -Id $PID
      [ordered]@{
        version = $Version; pid = $PID; started = $started.ToString('o'); lastSample = $lastSample.ToString('o')
        selfWorkingSetMB = [math]::Round($self.WorkingSet64 / 1MB); errors = $errorCount; dataDir = $DataDir
      } | ConvertTo-Json | ForEach-Object { [IO.File]::WriteAllText((Join-Path $DataDir 'heartbeat.json'), $_, $utf8) }
      # Guard against slow growth over weeks: exit and let the scheduled task start a fresh copy.
      if ($self.WorkingSet64 -gt 400MB) { Append-Record 'monitor' @{ event = 'restart-self'; workingSetMB = [math]::Round($self.WorkingSet64 / 1MB) }; break }
    }
  } catch {
    $errorCount++
    Write-ErrorLog "$($_.Exception.Message) at $($_.InvocationInfo.ScriptLineNumber)"
    Start-Sleep -Seconds 5
  }
  Start-Sleep -Seconds $PollSeconds
}
$mutex.ReleaseMutex()
