# 生成自签名代码签名证书，供 electron-builder 使用（可选）。
#
#   powershell -ExecutionPolicy Bypass -File scripts/make-signing-cert.ps1
#
# 生成后：
#   1. 证书在当前用户证书库（Personal）里，用于本机签名；
#   2. 若要本机 SmartScreen / 杀软不再提示「未知发布者」，需要把导出的 .cer 导入
#      「受信任的根证书颁发机构」——这等于让本机信任你自己签发的所有证书，
#      只有在自己机器上才建议这么做；
#   3. 构建时设置环境变量：
#        $env:CSC_LINK = "build\signing\codesign.pfx"
#        $env:CSC_KEY_PASSWORD = "你设置的密码"
#      electron-builder 会自动签名，exe 的「数字签名」页会显示你的名字。
#
# 注意：自签名证书对其它机器没有信任链，别人下载安装仍然会被 SmartScreen 拦截。
# 要真正消除提示，只能买商业代码签名证书。
param(
  [string]$Subject = "CN=DSH Desktop Console, O=Local Self-Signed",
  [string]$Password = "dsh-console-local",
  [string]$OutDir = "build\signing"
)

$ErrorActionPreference = "Stop"

$existing = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq $Subject } | Select-Object -First 1
if ($existing) {
  Write-Host "复用已有证书：$($existing.Thumbprint)"
  $cert = $existing
} else {
  $cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $Subject `
    -CertStoreLocation Cert:\CurrentUser\My `
    -KeyUsage DigitalSignature `
    -KeyLength 2048 `
    -KeyAlgorithm RSA `
    -HashAlgorithm SHA256 `
    -NotAfter (Get-Date).AddYears(5)
  Write-Host "已创建证书：$($cert.Thumbprint)"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$secure = ConvertTo-SecureString -String $Password -Force -AsPlainText
$pfx = Join-Path $OutDir "codesign.pfx"
$cer = Join-Path $OutDir "codesign.cer"

Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $secure | Out-Null
Export-Certificate -Cert $cert -FilePath $cer | Out-Null

Write-Host ""
Write-Host "已导出："
Write-Host "  PFX（含私钥，勿提交）：$pfx"
Write-Host "   CER（公钥）：        $cer"
Write-Host ""
Write-Host "构建时使用："
Write-Host "  `$env:CSC_LINK = `"$pfx`""
Write-Host "  `$env:CSC_KEY_PASSWORD = `"$Password`""
Write-Host "  npm run build"
