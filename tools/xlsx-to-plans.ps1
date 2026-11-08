<#
  把「科软考研进度追踪表.xlsx」的「本周排程」工作表转换成 plans/*.md

  用法：
    pwsh -File tools\xlsx-to-plans.ps1
    pwsh -File tools\xlsx-to-plans.ps1 -Xlsx "C:\path\xx.xlsx" -SheetName "本周排程"

  产出：plans/<第一个日期列的日期>.md
#>
param(
  [string]$Xlsx = "C:\Users\aysbxmxwyy.LAPTOP-AUJQFUBJ\OneDrive\Desktop\科软考研进度追踪表.xlsx",
  [string]$SheetName = "本周排程",
  [string]$OutDir = (Join-Path $PSScriptRoot "..\plans")
)

Add-Type -AssemblyName System.IO.Compression.FileSystem
$ErrorActionPreference = "Stop"

function Read-Entry([string]$file, [string]$name) {
  $zip = [System.IO.Compression.ZipFile]::OpenRead($file)
  try {
    $e = $zip.Entries | Where-Object { $_.FullName -eq $name }
    if (-not $e) { return $null }
    $sr = New-Object System.IO.StreamReader($e.Open(), [System.Text.Encoding]::UTF8)
    $t = $sr.ReadToEnd(); $sr.Close(); return $t
  } finally { $zip.Dispose() }
}

function Parse-Sheet([string]$xml, [string[]]$ss) {
  $rows = @()
  foreach ($rm in [regex]::Matches($xml, '<row[^>]*>(.*?)</row>', 'Singleline')) {
    $cells = @{}; $maxc = 0
    foreach ($cm in [regex]::Matches($rm.Groups[1].Value, '<c([^>]*)>(.*?)</c>', 'Singleline')) {
      $attr = $cm.Groups[1].Value; $inner = $cm.Groups[2].Value
      $rm2 = [regex]::Match($attr, 'r="([A-Z]+)\d+"'); if (-not $rm2.Success) { continue }
      $ci = 0; foreach ($ch in $rm2.Groups[1].Value.ToCharArray()) { $ci = $ci * 26 + ([int][char]$ch - 64) }
      if ($ci -gt $maxc) { $maxc = $ci }
      $tm = [regex]::Match($attr, 't="([^"]+)"')
      $type = if ($tm.Success) { $tm.Groups[1].Value } else { "n" }
      $val = ""
      if ($type -eq "s") {
        $vm = [regex]::Match($inner, '<v>(\d+)</v>')
        if ($vm.Success) { $i2 = [int]$vm.Groups[1].Value; if ($i2 -lt $ss.Count) { $val = $ss[$i2] } }
      } elseif ($type -eq "inlineStr") {
        $val = ([regex]::Matches($inner, '<t[^>]*>(.*?)</t>', 'Singleline') | ForEach-Object { $_.Groups[1].Value }) -join ""
      } else {
        $vm = [regex]::Match($inner, '<v>(.*?)</v>', 'Singleline')
        if ($vm.Success) { $val = $vm.Groups[1].Value }
      }
      $cells[$ci] = [System.Net.WebUtility]::HtmlDecode($val)
    }
    if ($cells.Count -eq 0) { continue }
    $arr = @(); for ($i = 1; $i -le $maxc; $i++) { $arr += $(if ($cells.ContainsKey($i)) { $cells[$i] } else { "" }) }
    $rows += , $arr
  }
  return , $rows
}

# 定位工作表文件
$wb = Read-Entry $Xlsx "xl/workbook.xml"
$rels = Read-Entry $Xlsx "xl/_rels/workbook.xml.rels"
$sheetId = $null
foreach ($m in [regex]::Matches($wb, '<sheet[^>]*>')) {
  if ($m.Value -match 'name="([^"]*)"' -and $Matches[1] -eq $SheetName) {
    if ($m.Value -match 'r:id="([^"]*)"') { $sheetId = $Matches[1] }
  }
}
if (-not $sheetId) { throw "找不到工作表：$SheetName" }
$target = $null
foreach ($m in [regex]::Matches($rels, '<Relationship[^>]*>')) {
  if ($m.Value -match 'Id="([^"]*)"' -and $Matches[1] -eq $sheetId -and $m.Value -match 'Target="([^"]*)"') { $target = $Matches[1] }
}
$target = ($target -replace '^/xl/', '') -replace '^\./', ''
$sheetPath = "xl/$target"

$ss = @()
$sx = Read-Entry $Xlsx "xl/sharedStrings.xml"
if ($sx) {
  foreach ($m in [regex]::Matches($sx, '<si>(.*?)</si>', 'Singleline')) {
    $ss += [System.Net.WebUtility]::HtmlDecode((([regex]::Matches($m.Groups[1].Value, '<t[^>]*>(.*?)</t>', 'Singleline') | ForEach-Object { $_.Groups[1].Value }) -join ""))
  }
}
$rows = Parse-Sheet (Read-Entry $Xlsx $sheetPath) $ss

# 表头里找带日期的列
$hdrIdx = -1
for ($i = 0; $i -lt [Math]::Min(10, $rows.Count); $i++) {
  $hits = 0
  for ($c = 1; $c -lt $rows[$i].Count; $c++) { if ([string]$rows[$i][$c] -match '\d{1,2}-\d{1,2}') { $hits++ } }
  if ($hits -ge 5) { $hdrIdx = $i; break }
}
if ($hdrIdx -lt 0) { throw "找不到表头行（应含多个 月-日）" }

$dateCols = @()
$hdr = $rows[$hdrIdx]
for ($i = 1; $i -lt $hdr.Count; $i++) {
  $m = [regex]::Match([string]$hdr[$i], '(\d{1,2})-(\d{1,2})')
  if (-not $m.Success) { continue }
  $lab = (([string]$hdr[$i]) -split "`r?`n")[0].Trim()
  $lab = ($lab -replace '\d{1,2}-\d{1,2}', '').Trim()
  $dateCols += [pscustomobject]@{ idx = $i; mm = [int]$m.Groups[1].Value; dd = [int]$m.Groups[2].Value; label = $lab }
}
if ($dateCols.Count -eq 0) { throw "表头里没有解析到日期" }

$byDate = [ordered]@{}
foreach ($dc in $dateCols) { $byDate[("{0:D2}.{1:D2}" -f $dc.mm, $dc.dd)] = New-Object System.Collections.ArrayList }

for ($r = $hdrIdx + 1; $r -lt $rows.Count; $r++) {
  $row = $rows[$r]
  if ($row.Count -eq 0) { continue }
  $tm = [regex]::Match([string]$row[0], '(\d{1,2}):(\d{2})\s*[–\-—]\s*(\d{1,2}):(\d{2})')
  if (-not $tm.Success) { continue }
  $range = "{0}:{1}-{2}:{3}" -f $tm.Groups[1].Value, $tm.Groups[2].Value, $tm.Groups[3].Value, $tm.Groups[4].Value
  foreach ($dc in $dateCols) {
    if ($dc.idx -ge $row.Count) { continue }
    $cell = [string]$row[$dc.idx]
    if ([string]::IsNullOrWhiteSpace($cell)) { continue }
    foreach ($part in ($cell -split "`r?`n")) {
      $t = $part.Trim()
      if ($t -eq "") { continue }
      if ($t -match '^【课】') { continue }
      if ($t -match '^[（(].*[）)]$') { continue }   # 纯括号旁注，不是任务
      if ($t -in @("午休", "休", "—", "-", "休息", "午休 ")) { continue }
      $null = $byDate[("{0:D2}.{1:D2}" -f $dc.mm, $dc.dd)].Add("$range $t")
    }
  }
}

$first = $dateCols[0]
$year = (Get-Date).Year
$out = @("# 本周排程", "")
foreach ($dc in $dateCols) {
  $key = "{0:D2}.{1:D2}" -f $dc.mm, $dc.dd
  $out += "## $key $($dc.label)"
  $out += ""
  $items = $byDate[$key]
  if ($items.Count -eq 0) { $out += "- （这天没排）" }
  else { foreach ($it in $items) { $out += "- $it" } }
  $out += ""
}

if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
$dest = Join-Path $OutDir ("{0}-{1:D2}-{2:D2}.md" -f $year, $first.mm, $first.dd)
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($dest, ($out -join "`n"), $enc)
Write-Host "已生成: $((Resolve-Path $dest).Path)"
Write-Host ("覆盖天数: " + $dateCols.Count)