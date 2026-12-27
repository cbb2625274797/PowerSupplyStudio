# Opt-in synthetic foreground test. Counts D3D9 Present completions, not DWM display frames.
param([string[]]$Views=@('dashboard','scope'), [string]$Phases='baseline,overlay')
$ErrorActionPreference='Stop'
$dll=Join-Path $PSScriptRoot 'bin\Release\net10.0-windows10.0.19041.0\PanelCheck.dll'
if (!(Test-Path $dll)) {throw 'Build PanelCheck in Release first'}
foreach ($view in $Views) {
    $name='PssMeasure'+[guid]::NewGuid().ToString('N')
    $etl=Join-Path $env:TEMP ($name+'.etl')
    $info=New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName='dotnet'; $info.Arguments='"'+$dll+'"'
    $info.UseShellExecute=$false; $info.RedirectStandardOutput=$true
    $info.EnvironmentVariables['PSS_PANEL_CHECK']='composition'
    $info.EnvironmentVariables['PSS_COMPOSITION_FOREGROUND']='1'
    $info.EnvironmentVariables['PSS_COMPOSITION_VIEW']=$view
    $info.EnvironmentVariables['PSS_COMPOSITION_PHASES']=$Phases
    & logman.exe start $name -p Microsoft-Windows-D3D9 0x2 5 -o $etl -ets | Out-Null
    if ($LASTEXITCODE) {throw 'ETW start failed'}
    try {
        try {
            $p=[Diagnostics.Process]::Start($info)
            $lines=$p.StandardOutput.ReadToEnd() -split '\r?\n'
            $p.WaitForExit()
            if ($p.ExitCode -ne 0) {throw 'PanelCheck failed'}
        } finally { & logman.exe stop $name -ets | Out-Null }
        $events=@(Get-WinEvent -Path $etl -Oldest | Where-Object {$_.ProcessId -eq $p.Id -and $_.Id -in 1,2})
        $windows=@($lines | Where-Object {$_ -like 'WINDOW *'})
        if (!$windows.Count) {throw 'Missing measurement interval'}
        foreach ($line in $windows) {
            $tag,$phase,$a,$b,$changes=$line.Split(' ')
            $seconds=([long]$b-[long]$a)/1e7
            $sample=@($events | Where-Object {$_.TimeCreated.ToUniversalTime().Ticks -ge [long]$a -and $_.TimeCreated.ToUniversalTime().Ticks -lt [long]$b})
            $chains=@($sample | Where-Object Id -eq 1 | Group-Object {$_.Properties[0].Value})
            $stop=@($sample | Where-Object Id -eq 2)
            $codes=@($stop | Where-Object {$_.Properties[0].Value -ne 0} | ForEach-Object {'0x{0:X8}' -f $_.Properties[0].Value} | Sort-Object -Unique)
            if ($codes.Count -or $chains.Count -ne 1 -or $stop.Count -lt 2 -or $seconds -lt 4.9) {
                Write-Warning "$view $phase INVALID codes=$codes (0x08760878=occluded) chains=$($chains.Count) count=$($stop.Count)"
                continue
            }
            $gap=@(for($i=1;$i -lt $stop.Count;$i++){($stop[$i].TimeCreated-$stop[$i-1].TimeCreated).TotalMilliseconds}) | Sort-Object
            '{0} {1} D3D9_success/s={2:F1} trace_moves/s={3:F1} p95_ms={4:F2} max_ms={5:F2}' -f $view,$phase,($stop.Count/$seconds),([int]$changes/$seconds),$gap[[math]::Ceiling($gap.Count*.95)-1],$gap[-1]
        }
    } finally { if(Test-Path $etl) {Remove-Item -LiteralPath $etl} }
}
