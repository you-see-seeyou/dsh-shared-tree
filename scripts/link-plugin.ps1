# 把一个 workspace 自建插件以 link: 形式装进指定 profile（可复用，支持多 profile）。
#
# 与源包自带的 install.ps1 同一套三步，但 profile 可传参、幂等可重跑：
#   1) dependencies 追加 link: 条目（已有则跳过，不覆盖用户写的值）
#   2) dsh.profile.bundles 追加包名  ← 宿主 boot 时读它才加载
#   3) node_modules\<pkg> 建 Junction ← Node/宿主按名解析的必要条件
# 不跑 pnpm（该插件清单明令禁止；pnpm add 会剪掉 node_modules 里的编外目录）。
# 不碰 @deepseek-ai junction。
#
# 用法：
#   pwsh -File scripts\link-plugin.ps1 -Profile coding -Source <插件目录> -PackageName <包名>
#   pwsh -File scripts\link-plugin.ps1 -Profile coding,apl_ddr -Source <插件目录> -PackageName <包名> -WhatIf
#   pwsh -File scripts\link-plugin.ps1 -Profile coding -Source <插件目录> -PackageName <包名> -Undo      # 回滚
#
# 回滚也可一行手工做（见每步输出的 ROLLBACK 提示）。

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string[]]$Profile,
    # 本机路径一律显式传参或用环境变量：不把个人目录写死进仓库。
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$PackageName,
    [string]$ProfilesRoot = $(if ($env:DSH_HOME) { Join-Path $env:DSH_HOME 'profiles' } else { Join-Path $HOME '.dsh\profiles' }),
    [switch]$Undo,
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

# `pwsh -File` 把参数当字符串字面量传，不做 PowerShell 表达式解析：
# `-Profile a,b,c` 会收到**一个**字符串 "a,b,c" 而不是数组。这里统一再 split 一次，
# 让 -File 与 -Command 两种调用方式、逗号与空格两种写法都能用。
$Profile = @($Profile | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
if ($Profile.Count -eq 0) { throw 'no profile given' }

if (-not (Test-Path $Source)) { throw "source missing: $Source" }
$srcReal = (Resolve-Path $Source).Path
# 受保护 scope：绝不改写 dsh 安装目录的 junction。
if ($PackageName -like '@deepseek-ai/*') { throw "refusing to touch protected scope: $PackageName" }

foreach ($name in $Profile) {
    if ($name -eq 'node_modules' -or $name.StartsWith('.')) { throw "invalid profile name: $name" }
    $dir = Join-Path $ProfilesRoot $name
    $pkgJson = Join-Path $dir 'package.json'
    $nm = Join-Path $dir 'node_modules'
    $link = Join-Path $nm $PackageName

    Write-Host ''
    Write-Host "=== profile: $name ==="
    if (-not (Test-Path $pkgJson)) { Write-Host "  [skip] no package.json"; continue }

    if ($Undo) {
        # 回滚：优先用本脚本的备份还原；没有备份就精确摘条目（不动其他依赖）。
        $backup = Get-ChildItem $dir -Filter 'package.json.bak-*-linkplugin' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($backup) {
            if ($WhatIf) { Write-Host "  [WhatIf] restore from $($backup.Name)" }
            else {
                Copy-Item $backup.FullName $pkgJson -Force
                Write-Host "  restored package.json from $($backup.Name)"
            }
        } else {
            $j = Get-Content $pkgJson -Raw | ConvertFrom-Json
            if ($j.dependencies -and ($j.dependencies.PSObject.Properties.Name -contains $PackageName)) {
                if ($WhatIf) { Write-Host "  [WhatIf] remove dependency $PackageName" }
                else { $j.dependencies.PSObject.Properties.Remove($PackageName) }
            }
            if ($j.dsh.profile.bundles -contains $PackageName) {
                if ($WhatIf) { Write-Host "  [WhatIf] remove bundle $PackageName" }
                else { $j.dsh.profile.bundles = @($j.dsh.profile.bundles | Where-Object { $_ -ne $PackageName }) }
            }
            if (-not $WhatIf) { $j | ConvertTo-Json -Depth 20 | Set-Content $pkgJson -Encoding utf8 }
        }
        if (Test-Path $link) {
            $item = Get-Item $link -Force
            if (-not $item.LinkType) { throw "refusing to remove a REAL directory: $link" }
            if ($WhatIf) { Write-Host "  [WhatIf] remove junction $link" }
            else {
                cmd /c rmdir "`"$link`"" | Out-Null   # 只删链接本身，源目录保留
                Write-Host '  junction removed (source dir kept)'
            }
        }
        Write-Host '  UNDONE. Restart DSH to apply.'
        continue
    }

    # ── 安装 ────────────────────────────────────────────────────────────
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = "$pkgJson.bak-$stamp-linkplugin"
    if ($WhatIf) { Write-Host "  [WhatIf] backup -> $backup" }
    else { Copy-Item $pkgJson $backup -Force; Write-Host "  backup -> $backup" }

    # 1) dependencies
    $j = Get-Content $pkgJson -Raw | ConvertFrom-Json
    if (-not $j.dependencies) {
        if ($WhatIf) { Write-Host '  [WhatIf] create dependencies block' }
        else { $j | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force }
    }
    $existing = $j.dependencies.PSObject.Properties[$PackageName]
    $wantSpec = "link:$($srcReal -replace '\\','/')"
    if ($existing) {
        Write-Host "  [skip] dependency already present: $($existing.Value)"
    } else {
        if ($WhatIf) { Write-Host "  [WhatIf] dependency += $wantSpec" }
        else {
            $j.dependencies | Add-Member -NotePropertyName $PackageName -NotePropertyValue $wantSpec -Force
            $j | ConvertTo-Json -Depth 20 | Set-Content $pkgJson -Encoding utf8
            Write-Host "  dependency added: $wantSpec"
        }
    }

    # 2) bundles（重读，避免覆盖上一步的写入）
    $j = Get-Content $pkgJson -Raw | ConvertFrom-Json
    if (-not $j.dsh) { $j | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) -Force }
    if (-not $j.dsh.profile) { $j.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) -Force }
    if (-not $j.dsh.profile.bundles) { $j.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @() -Force }
    if ($j.dsh.profile.bundles -contains $PackageName) {
        Write-Host '  [skip] bundle already listed'
    } else {
        if ($WhatIf) { Write-Host "  [WhatIf] bundles += $PackageName" }
        else {
            $j.dsh.profile.bundles = @($j.dsh.profile.bundles) + $PackageName
            $j | ConvertTo-Json -Depth 20 | Set-Content $pkgJson -Encoding utf8
            Write-Host "  bundle appended: $PackageName"
        }
    }

    # 3) junction（Node 按名解析的必要条件）
    if (Test-Path $link) {
        $item = Get-Item $link -Force
        if ($item.LinkType) {
            Write-Host "  [skip] link already exists: $($item.LinkType) -> $($item.Target)"
        } else {
            throw "a REAL directory occupies $link — remove it manually first (refusing to overwrite)"
        }
    } else {
        if ($WhatIf) { Write-Host "  [WhatIf] mklink /J $link -> $srcReal" }
        else {
            if (-not (Test-Path $nm)) { New-Item -ItemType Directory -Path $nm | Out-Null }
            cmd /c mklink /J "`"$link`"" "`"$srcReal`"" | Out-Null
            if (-not (Test-Path $link)) { throw "junction creation failed: $link" }
            Write-Host "  junction created -> $srcReal"
        }
    }

    Write-Host "  ROLLBACK: pwsh -File `"$PSCommandPath`" -Profile $name -Undo"
}

Write-Host ''
Write-Host 'DONE. Restart DSH for the target profile (bundles are read at boot).'
