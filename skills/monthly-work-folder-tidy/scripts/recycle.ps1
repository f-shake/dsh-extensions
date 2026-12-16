<#
.SYNOPSIS
    把文件删到回收站：静默、不弹框、可还原。

.DESCRIPTION
    用 Shell 的 SHFileOperation 走 FO_DELETE + FOF_ALLOWUNDO，等同于资源管理器里按删除键，
    但加了 SILENT/NOERRORUI，文件被 Office 占用时只会返回错误码，不会弹对话框把脚本挂住
    （Microsoft.VisualBasic 的 DeleteFile 会挂）。路径按字面量处理，不支持通配符。

.PARAMETER Path
    要删除的一个或多个完整路径。

.PARAMETER WhatIf
    只检查存在性并打印，不真正删除。

.EXAMPLE
    & "C:\Users\autod\.dsh\skills\monthly-work-folder-tidy\scripts\recycle.ps1" -Path 'C:\a\旧版.pdf','C:\a\副本(1).docx'

.EXAMPLE
    & .\recycle.ps1 -Path 'C:\a\垃圾.txt' -WhatIf
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)]
    [string[]] $Path,
    [switch] $WhatIf
)

$ErrorActionPreference = 'Stop'

if (-not ('RecycleHelper' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class RecycleHelper
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct SHFILEOPSTRUCT
    {
        public IntPtr hwnd;
        public uint wFunc;
        [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
        [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
        public ushort fFlags;
        public int fAnyOperationsAborted;
        public IntPtr hNameMappings;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SHFileOperation(ref SHFILEOPSTRUCT lpFileOp);

    public static int Delete(string path)
    {
        SHFILEOPSTRUCT op = new SHFILEOPSTRUCT();
        op.wFunc = 3; // FO_DELETE
        op.pFrom = path + "\0\0";
        // ALLOWUNDO | SILENT | NOCONFIRMATION | NOERRORUI | NOCONFIRMMKDIR
        op.fFlags = 0x0040 | 0x0004 | 0x0010 | 0x0400 | 0x0200;
        return SHFileOperation(ref op);
    }
}
'@ -Language CSharp
}

$failed = 0
foreach ($p in $Path) {
    if (-not (Test-Path -LiteralPath $p)) {
        "missing:  $p"
        continue
    }
    if (Test-Path -LiteralPath $p -PathType Container) {
        "skip (目录需手工确认): $p"
        $failed++
        continue
    }
    if ($WhatIf) {
        "would recycle: $p"
        continue
    }
    $code = [RecycleHelper]::Delete($p)
    if ($code -eq 0 -and -not (Test-Path -LiteralPath $p)) {
        "recycled: $p"
    }
    else {
        "FAILED($code): $p"
        $failed++
    }
}

if ($failed -gt 0) { exit 1 }
