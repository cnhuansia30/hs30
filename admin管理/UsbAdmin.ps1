[CmdletBinding()]
param([switch]$Setup,[switch]$NoBrowser,[int]$Port=0)
$ErrorActionPreference='Stop'
$GitHubBase='https://api.github.com'
$Utf8=New-Object System.Text.UTF8Encoding($false)
$PrivateDir=Join-Path $PSScriptRoot 'private'
$ConfigFile=Join-Path $PrivateDir 'settings.json'
$RuntimeFile=Join-Path $PrivateDir 'runtime.json'
$AppDir=Join-Path $PSScriptRoot 'app'
$CacheDir=Join-Path $PSScriptRoot 'cache'
$script:ImageShas=@{}
$script:ImageMemory=@{}
$script:Running=$true
$Config=$null
$Listener=$null
$RunLock=$null
Add-Type -AssemblyName System.Net.Http
. (Join-Path $PSScriptRoot 'FacebookImport.ps1')
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
$Handler=New-Object System.Net.Http.HttpClientHandler
$Handler.AllowAutoRedirect=$false
$Http=New-Object System.Net.Http.HttpClient($Handler)
$Http.Timeout=[TimeSpan]::FromSeconds(40)

function Assert-USBWriteAccess {
    $probe=Join-Path $PrivateDir ('.write-check-'+[Guid]::NewGuid().ToString('N'))
    try {
        [IO.Directory]::CreateDirectory($PrivateDir) | Out-Null
        [IO.File]::WriteAllText($probe,'USB write check',$Utf8)
        [IO.File]::Delete($probe)
    } catch {
        throw ('無法寫入管理程式資料夾：'+$PrivateDir+'。若放在 OneDrive、個人文件或其他受保護位置，Windows 受控資料夾存取可能封鎖 PowerShell。請將整個資料夾解壓到實際 USB（例如 E:\HS30-USB管理），再啟動；或使用可寫入的非同步資料夾。不需要關閉防護，也不會將授權改存到其他電腦位置。')
    } finally {
        if([IO.File]::Exists($probe)){try{[IO.File]::Delete($probe)}catch{}}
    }
}

function GitHub-Request([string]$ApiPath,[string]$Method='GET',[byte[]]$Body=$null) {
    $uri=New-Object Uri($GitHubBase+$ApiPath)
    $prefix='/repos/'+$Config.owner+'/'+$Config.repo
    $decoded=[Uri]::UnescapeDataString($uri.AbsolutePath)
    if ($uri.Authority -ne ([Uri]$GitHubBase).Authority -or ($decoded -ne $prefix -and -not $decoded.StartsWith($prefix+'/',[StringComparison]::OrdinalIgnoreCase))) { throw '不允許存取其他儲存庫。' }
    $request=New-Object System.Net.Http.HttpRequestMessage((New-Object System.Net.Http.HttpMethod($Method)),$uri)
    try {
        $request.Headers.Add('User-Agent','HS30-USB-Admin/1.0')
        $request.Headers.Add('Accept','application/vnd.github+json')
        $request.Headers.Add('Authorization','Bearer '+$Config.token)
        $request.Headers.Add('X-GitHub-Api-Version','2022-11-28')
        if ($Body -and $Body.Length) {
            $request.Content=New-Object System.Net.Http.ByteArrayContent(,$Body)
            $request.Content.Headers.ContentType=New-Object System.Net.Http.Headers.MediaTypeHeaderValue('application/json')
        }
        $response=$Http.SendAsync($request).GetAwaiter().GetResult()
        try {
            $bytes=$response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
            return [pscustomobject]@{Status=[int]$response.StatusCode;Bytes=$bytes}
        } finally { $response.Dispose() }
    } finally { $request.Dispose() }
}

function Configure-USB {
    Write-Host ''
    Write-Host '番社參拾 USB 管理程式首次設定或更新授權'
    Write-Host '只需設定一次；以後不同電腦可直接啟動。'
    $owner=Read-Host 'GitHub 帳號（直接 Enter 使用 ericvu-cd）'
    if (-not $owner) {$owner='ericvu-cd'}
    $repo=Read-Host 'repo 名稱（直接 Enter 使用 hs30）'
    if (-not $repo) {$repo='hs30'}
    if ($owner -notmatch '^[A-Za-z0-9-]{1,39}$' -or $repo -notmatch '^[A-Za-z0-9_.-]{1,100}$' -or $repo -in @('.','..')) {throw '帳號或 repo 名稱格式不正確。'}
    $secure=Read-Host '貼上 Token（輸入不會顯示）' -AsSecureString
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {$token=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim()} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}
    if (-not $token -or $token -match '\s') {throw 'Token 未填寫或包含空白。'}
    $script:Config=[pscustomobject]@{owner=$owner;repo=$repo;token=$token;siteUrl=('https://'+$owner+'.github.io/'+$repo+'/')}
    $result=GitHub-Request ('/repos/'+$owner+'/'+$repo)
    if ($result.Status -ne 200) {throw ('無法讀取儲存庫，GitHub 回應 HTTP '+$result.Status+'。請確認 Token 與儲存庫權限。')}
    [IO.Directory]::CreateDirectory($PrivateDir) | Out-Null
    [IO.File]::WriteAllText($ConfigFile,($script:Config|ConvertTo-Json),$Utf8)
    $token=$null;$secure.Dispose()
    Write-Host '設定完成。授權保存在 USB 的 private/settings.json；請勿公開上傳。'
}

function Read-HttpRequest($Stream) {
    $head=New-Object IO.MemoryStream
    try {
        $tail=0
        while ($head.Length -lt 16384) {
            $b=$Stream.ReadByte();if ($b -lt 0) {return $null}
            $head.WriteByte([byte]$b)
            $tail=(($tail -shl 8) -bor $b) -band 0xFFFFFFFFL
            if ($tail -eq 0x0D0A0D0A) {break}
        }
        if ($tail -ne 0x0D0A0D0A) {throw 'Request headers too large'}
        $lines=[Text.Encoding]::ASCII.GetString($head.ToArray()).Split(@("`r`n"),[StringSplitOptions]::None)
        if ($lines[0] -notmatch '^(GET|POST|PATCH|HEAD|OPTIONS) (/[^ ]*) HTTP/1\.[01]$') {throw 'Unsupported request'}
        $method=$Matches[1];$target=$Matches[2];$headers=@{}
        for ($i=1;$i -lt $lines.Length;$i++) {
            if (-not $lines[$i]) {continue}
            $at=$lines[$i].IndexOf(':');if($at -lt 1){throw 'Invalid header'}
            $name=$lines[$i].Substring(0,$at).Trim().ToLowerInvariant()
            if ($headers.ContainsKey($name)) {throw 'Duplicate header'}
            $headers[$name]=$lines[$i].Substring($at+1).Trim()
        }
        if ($headers.ContainsKey('transfer-encoding')) {throw 'Transfer encoding not supported'}
        $length=0
        if ($headers.ContainsKey('content-length')) {
            if(-not [int]::TryParse($headers['content-length'],[ref]$length) -or $length -lt 0 -or $length -gt 67108864) {throw 'Request body too large'}
        }
        $body=New-Object byte[] $length;$read=0
        while($read -lt $length) {$n=$Stream.Read($body,$read,$length-$read);if($n -le 0){throw 'Incomplete request body'};$read+=$n}
        return [pscustomobject]@{Method=$method;Target=$target;Headers=$headers;Body=$body}
    } finally {$head.Dispose()}
}

function Send-Response($Stream,[int]$Status,[byte[]]$Bytes,[string]$Type='application/json; charset=utf-8') {
    if ($null -eq $Bytes) {$Bytes=New-Object byte[] 0}
    $header="HTTP/1.1 $Status Response`r`nContent-Type: $Type`r`nContent-Length: $($Bytes.Length)`r`nConnection: close`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nReferrer-Policy: no-referrer`r`nContent-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' https://public-api.wordpress.com; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`r`n`r`n"
    $h=[Text.Encoding]::ASCII.GetBytes($header);$Stream.Write($h,0,$h.Length)
    if($Bytes.Length){$Stream.Write($Bytes,0,$Bytes.Length)}
    $Stream.Flush()
}
function Json-Response($Stream,[int]$Status,$Value) {Send-Response $Stream $Status $Utf8.GetBytes(($Value|ConvertTo-Json -Depth 12 -Compress))}

function Handle-Request($Stream,$Req) {
    if ($Req.Headers['host'] -ne $Authority) {Json-Response $Stream 403 @{message='無效的本機網址。'};return}
    if ($Req.Headers['sec-fetch-site'] -eq 'cross-site' -or ($Req.Headers['origin'] -and $Req.Headers['origin'] -ne $BaseUrl)) {Json-Response $Stream 403 @{message='不接受其他網站的請求。'};return}
    $parts=$Req.Target -split '\?',2;$path=[Uri]::UnescapeDataString($parts[0])
    if ($path.Contains('\') -or $path.Contains([char]0) -or $path -match '(^|/)\.\.(/|$)') {Json-Response $Stream 400 @{message='無效的路徑。'};return}
    if ($path -eq '/local/session' -and $Req.Method -eq 'GET') {
        if ($Req.Headers['x-usb-client'] -ne '1') {Json-Response $Stream 403 @{message='請從管理介面開啟。'};return}
        Json-Response $Stream 200 @{owner=$Config.owner;repo=$Config.repo;siteUrl=$Config.siteUrl;session=$SessionKey};return
    }
    if ($path.StartsWith('/github/') -or $path -eq '/local/stop' -or $path -in @('/local/facebook-post','/local/facebook-image')) {
        if ($Req.Headers['x-usb-session'] -cne $SessionKey) {Json-Response $Stream 403 @{message='本機工作階段已失效，請重新整理。'};return}
        if ($Req.Method -notin @('GET','POST','PATCH')) {Json-Response $Stream 405 @{message='不支援的操作。'};return}
        if ($Req.Method -ne 'GET' -and $Req.Headers['origin'] -ne $BaseUrl) {Json-Response $Stream 403 @{message='發布必須來自本機管理頁面。'};return}
        if ($path -eq '/local/stop') {
            if ($Req.Method -ne 'POST') {Json-Response $Stream 405 @{message='請使用結束按鈕。'};return}
            Json-Response $Stream 200 @{stopped=$true};$script:Running=$false;return
        }
        if ($path -in @('/local/facebook-post','/local/facebook-image')) {
            if($Req.Method -ne 'POST'){Json-Response $Stream 405 @{message='請使用讀取按鈕。'};return}
            try {
                if($Req.Body.Length -gt 8192){throw '網址內容太長。'}
                $inputData=$Utf8.GetString($Req.Body)|ConvertFrom-Json
                if($path -eq '/local/facebook-image'){
                    $file=Get-FacebookPublicFile ([string]$inputData.url) -Image
                    Send-Response $Stream 200 $file.Bytes $file.Type;return
                }
                $file=Get-FacebookPublicFile ([string]$inputData.url)
                $result=ConvertFrom-FacebookHtml ($Utf8.GetString($file.Bytes))
                Json-Response $Stream 200 $result;return
            } catch {
                if($path -eq '/local/facebook-post'){Json-Response $Stream 200 @{text='';message='無法取得完整公開貼文。請開啟原貼文，貼上文字並手動上傳照片。'};return}
                Json-Response $Stream 400 @{message='無法取得封面，請改為手動上傳照片。'};return
            }
        }
        $apiPath=$Req.Target.Substring('/github'.Length)
        try {$result=GitHub-Request $apiPath $Req.Method $Req.Body} catch {Json-Response $Stream 502 @{message='無法連線 GitHub。請檢查網路或更新 USB 授權。'};return}
        if ($result.Status -eq 200 -and $Req.Method -eq 'GET' -and $path -match '/git/trees/') {
            $obj=$Utf8.GetString($result.Bytes)|ConvertFrom-Json
            if($obj.truncated){Json-Response $Stream 422 @{message='儲存庫檔案樹超過 API 上限，請先整理後再操作。'};return}
            $script:ImageShas=@{}
            foreach($item in $obj.tree){if($item.type -eq 'blob' -and $item.path -match '^uploads/.+\.(jpe?g|png|gif|webp|avif|svg)$'){$script:ImageShas[$item.path]=$item.sha}}
        }
        Send-Response $Stream $result.Status $result.Bytes;return
    }
    if ($Req.Method -ne 'GET') {Json-Response $Stream 405 @{message='不支援的操作。'};return}
    if ($path.StartsWith('/uploads/')) {
        $relative=$path.TrimStart('/');$blob=$script:ImageShas[$relative]
        if (-not $blob -or $blob -notmatch '^[a-f0-9]{40}$') {Json-Response $Stream 404 @{message='找不到照片。'};return}
        $cached=Join-Path $CacheDir $blob
        if ($script:ImageMemory.ContainsKey($blob)) {$bytes=$script:ImageMemory[$blob]}
        elseif(Test-Path -LiteralPath $cached){$bytes=[IO.File]::ReadAllBytes($cached);$script:ImageMemory[$blob]=$bytes}
        else {
            try {
                $result=GitHub-Request ('/repos/'+$Config.owner+'/'+$Config.repo+'/git/blobs/'+$blob)
                if($result.Status -ne 200){Send-Response $Stream $result.Status $result.Bytes;return}
                $obj=$Utf8.GetString($result.Bytes)|ConvertFrom-Json
                if($obj.encoding -ne 'base64'){throw 'Unexpected image encoding'}
                $bytes=[Convert]::FromBase64String($obj.content)
                $hash=[Security.Cryptography.SHA1]::Create();try{$prefix=$Utf8.GetBytes('blob '+$bytes.Length+[char]0);$all=New-Object byte[] ($prefix.Length+$bytes.Length);[Array]::Copy($prefix,0,$all,0,$prefix.Length);[Array]::Copy($bytes,0,$all,$prefix.Length,$bytes.Length);$actual=([BitConverter]::ToString($hash.ComputeHash($all))).Replace('-','').ToLowerInvariant()}finally{$hash.Dispose()}
                if($actual -ne $blob){throw 'Image integrity mismatch'}
                [IO.Directory]::CreateDirectory($CacheDir)|Out-Null;[IO.File]::WriteAllBytes($cached,$bytes);$script:ImageMemory[$blob]=$bytes
            }catch{Json-Response $Stream 502 @{message='照片讀取失敗，請稍後重新整理。'};return}
        }
        $ext=[IO.Path]::GetExtension($relative).ToLowerInvariant();$types=@{'.jpg'='image/jpeg';'.jpeg'='image/jpeg';'.png'='image/png';'.gif'='image/gif';'.webp'='image/webp';'.avif'='image/avif';'.svg'='image/svg+xml'}
        Send-Response $Stream 200 $bytes $types[$ext];return
    }
    $static=@{'/'='admin.html';'/admin.html'='admin.html';'/admin.js'='admin.js';'/admin.css'='admin.css';'/content-settings.js'='content-settings.js';'/visit-hours.js'='visit-hours.js';'/portable.js'='portable.js'}
    if(-not $static.ContainsKey($path)){Json-Response $Stream 404 @{message='找不到檔案。'};return}
    $file=$static[$path];$mime='application/javascript; charset=utf-8'
    if($file.EndsWith('.html')){$mime='text/html; charset=utf-8'}elseif($file.EndsWith('.css')){$mime='text/css; charset=utf-8'}
    Send-Response $Stream 200 ([IO.File]::ReadAllBytes((Join-Path $AppDir $file))) $mime
}

try {
    Assert-USBWriteAccess
    if($Setup -or -not (Test-Path -LiteralPath $ConfigFile)) {Configure-USB;if($Setup){exit 0}}
    $Config=[IO.File]::ReadAllText($ConfigFile,$Utf8)|ConvertFrom-Json
    if($Config.owner -notmatch '^[A-Za-z0-9-]{1,39}$' -or $Config.repo -notmatch '^[A-Za-z0-9_.-]{1,100}$' -or $Config.repo -in @('.','..') -or -not $Config.token -or $Config.token -match '\s'){throw 'USB 設定不完整，請執行「首次設定或更新授權.cmd」。'}
    $siteUri=$null;if(-not [Uri]::TryCreate([string]$Config.siteUrl,[UriKind]::Absolute,[ref]$siteUri) -or $siteUri.Scheme -ne 'https'){$Config.siteUrl='https://'+$Config.owner+'.github.io/'+$Config.repo+'/'}
    try {$RunLock=[IO.File]::Open((Join-Path $PrivateDir 'server.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}catch{throw '這份 USB 管理程式已啟動。請使用原本的視窗，或先結束後再重開。'}
    $rng=[Security.Cryptography.RandomNumberGenerator]::Create();try{$random=New-Object byte[] 32;$rng.GetBytes($random);$SessionKey=([BitConverter]::ToString($random)).Replace('-','').ToLowerInvariant()}finally{$rng.Dispose()}
    $Listener=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,$Port);$Listener.Start()
    $actualPort=([Net.IPEndPoint]$Listener.LocalEndpoint).Port;$Authority='127.0.0.1:'+$actualPort;$BaseUrl='http://'+$Authority
    [IO.File]::WriteAllText($RuntimeFile,(@{url=$BaseUrl+'/admin.html';pid=$PID}|ConvertTo-Json),$Utf8)
    Write-Output ('USB_ADMIN_URL='+$BaseUrl+'/admin.html')
    Write-Host '管理程式已啟動。使用完成請按右上方「結束 USB 管理」，再退出 USB。'
    if(-not $NoBrowser){Start-Process ($BaseUrl+'/admin.html')}
    while($script:Running){
        $client=$Listener.AcceptTcpClient();$stream=$client.GetStream();$stream.ReadTimeout=5000;$stream.WriteTimeout=20000
        try{$req=Read-HttpRequest $stream;if($req){Handle-Request $stream $req}}
        catch{try{Json-Response $stream 400 @{message='請求未完成，請重新整理管理頁面。'}}catch{}}
        finally{$stream.Dispose();$client.Close()}
    }
}catch{
    Write-Host ('啟動失敗：'+$_.Exception.Message) -ForegroundColor Red
    exit 1
}finally{
    if($Listener){$Listener.Stop()}
    if($RunLock){$RunLock.Dispose();if(Test-Path -LiteralPath $RuntimeFile){try{Remove-Item -LiteralPath $RuntimeFile -Force}catch{}}}
    $Http.Dispose();$Handler.Dispose();$Config=$null
}
