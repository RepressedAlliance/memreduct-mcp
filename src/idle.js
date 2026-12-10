// How much RAM is held by processes that are doing nothing. Cleaning frees memory for good
// only when its owners are idle: memory in active use is read back within minutes (in a
// month of measurements, a clean during heavy work kept a median of 55 MB after 5 minutes).
import { powershell } from './memreduct.js';

const SAMPLE_SECONDS = 4;

// Two snapshots a few seconds apart: a process whose CPU time did not move holds idle memory.
const SCRIPT = `
$a = @{}; foreach ($p in Get-Process) { try { $a[$p.Id] = $p.TotalProcessorTime.TotalSeconds } catch { } }
Start-Sleep -Seconds ${SAMPLE_SECONDS}
$idle = 0; $active = 0; $names = @{}
foreach ($p in Get-Process) {
  $ws = $p.WorkingSet64; if ($ws -lt 30MB -or $p.Id -eq $PID) { continue }
  $cpu = $null; try { $cpu = $p.TotalProcessorTime.TotalSeconds } catch { }
  if ($null -ne $cpu -and $a.ContainsKey($p.Id) -and ($cpu - $a[$p.Id]) -lt 0.05) {
    $idle += $ws; $names[$p.ProcessName] = $names[$p.ProcessName] + $ws
  } else { $active += $ws }
}
$top = $names.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 3 | ForEach-Object { '{0} {1:N1} GB' -f $_.Key, ($_.Value / 1GB) }
[pscustomobject]@{ idleMB = [math]::Round($idle / 1MB); activeMB = [math]::Round($active / 1MB); topIdle = @($top) } | ConvertTo-Json -Compress`;

/** { idleMB, activeMB, topIdle } or null if it could not be measured. */
export async function estimateIdle() {
  try {
    return JSON.parse(await powershell(SCRIPT, 30000));
  } catch {
    return null;
  }
}
