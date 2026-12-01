# USB-only, best-effort public Facebook reader. Never sends GitHub credentials.
function Test-FacebookUrl([string]$Value,[switch]$Image) {
    $uri=$null
    if(-not [Uri]::TryCreate($Value,[UriKind]::Absolute,[ref]$uri) -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Port -ne 443){return $false}
    if($Image){return $uri.DnsSafeHost -match '(^|\.)fbcdn\.net$'}
    return $uri.DnsSafeHost -in @('facebook.com','www.facebook.com','m.facebook.com') -and $uri.AbsolutePath -ne '/'
}
function Get-FacebookPublicFile([string]$Url,[switch]$Image) {
    if(-not (Test-FacebookUrl $Url -Image:$Image)){throw '網址不在允許的 Facebook 來源範圍。'}
    $handler=New-Object Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect=$false
    $handler.AutomaticDecompression=[Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
    $client=New-Object Net.Http.HttpClient($handler)
    $client.Timeout=[TimeSpan]::FromSeconds(20)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('Mozilla/5.0 HS30-USB-Reader/1.0')
    $limit=2000000;if($Image){$limit=20000000}
    try {
        for($redirect=0;$redirect -le 3;$redirect++){
            if(-not (Test-FacebookUrl $Url -Image:$Image)){throw '來源重新導向至不允許的網站。'}
            $response=$client.GetAsync($Url,[Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            try {
                if([int]$response.StatusCode -in @(301,302,303,307,308)){
                    if(-not $response.Headers.Location){throw '無效的重新導向。'}
                    $Url=([Uri]::new([Uri]$Url,$response.Headers.Location)).AbsoluteUri
                    continue
                }
                if(-not $response.IsSuccessStatusCode){throw 'Facebook 未提供公開內容，請改用貼上文字及上傳照片。'}
                $type=[string]$response.Content.Headers.ContentType.MediaType
                if($Image -and $type -notin @('image/jpeg','image/png','image/webp','image/avif')){throw '來源不是可接受的照片格式。'}
                if($response.Content.Headers.ContentLength -gt $limit){throw '來源檔案太大，請改為手動上傳。'}
                $stream=$response.Content.ReadAsStreamAsync().GetAwaiter().GetResult();$memory=New-Object IO.MemoryStream
                try {
                    $buffer=New-Object byte[] 8192
                    while(($count=$stream.Read($buffer,0,$buffer.Length)) -gt 0){if($memory.Length+$count -gt $limit){throw '來源內容太大，請改為手動處理。'};$memory.Write($buffer,0,$count)}
                    return [pscustomobject]@{Bytes=$memory.ToArray();Type=$type}
                }finally{$stream.Dispose();$memory.Dispose()}
            }finally{$response.Dispose()}
        }
        throw '重新導向過多，請改為貼上文字及上傳照片。'
    }finally{$client.Dispose();$handler.Dispose()}
}
function ConvertFrom-FacebookHtml([string]$Html) {
    $meta=@{}
    foreach($tag in [regex]::Matches($Html,'(?is)<meta\b[^>]*>')){
        $attrs=@{}
        foreach($attr in [regex]::Matches($tag.Value,'(?is)([\w:-]+)\s*=\s*(["''])(.*?)\2')){$attrs[$attr.Groups[1].Value.ToLowerInvariant()]=[Net.WebUtility]::HtmlDecode($attr.Groups[3].Value)}
        $key=$attrs['property'];if(-not $key){$key=$attrs['name']};if($key -and $attrs.ContainsKey('content')){$meta[$key]=$attrs['content']}
    }
    $text='';$date='';$complete=$false
    foreach($script in [regex]::Matches($Html,'(?is)<script\b[^>]*type\s*=\s*["'']application/ld\+json["''][^>]*>(.*?)</script>')){
        try{
            $ld=$script.Groups[1].Value|ConvertFrom-Json
            foreach($item in @($ld)+@($ld.'@graph')){
                if($item.articleBody){$text=[string]$item.articleBody;$complete=$true;if($item.datePublished){$date=([DateTimeOffset]::Parse([string]$item.datePublished)).ToOffset([TimeSpan]::FromHours(8)).ToString('yyyy-MM-dd')};break}
            }
        }catch{}
        if($text){break}
    }
    if(-not $text){
        $message=[regex]::Match($Html,'(?s)"message"\s*:\s*\{\s*"text"\s*:\s*("(?:\\.|[^"\\])*")')
        if($message.Success){try{$text=$message.Groups[1].Value|ConvertFrom-Json;$complete=$true}catch{}}
    }
    if(-not $text){$text=$meta['og:description'];$complete=$false}
    $title=([string]$meta['og:title']) -replace '\s*\|\s*Facebook\s*$',''
    if($title -match '^(Facebook|登入|Log in|Log into Facebook)$' -or $text -match '^(Log into Facebook|登入 Facebook|Log in to Facebook)'){$text=''}
    if(-not $date -and $meta['article:published_time']){try{$date=([DateTimeOffset]::Parse($meta['article:published_time'])).ToOffset([TimeSpan]::FromHours(8)).ToString('yyyy-MM-dd')}catch{}}
    if($text -match '(…|\.\.\.)\s*$'){$complete=$false}
    if(-not $text){return @{text='';message='Facebook 沒有提供可讀取的公開貼文。請開啟原貼文，將完整文字貼到下方並選擇照片。'}}
    $message='已讀取公開內容；請逐項核對文字、日期及圖片。'
    if(-not $complete){$message='目前只能取得預覽文字，可能不完整。請對照原貼文，補上完整內容後再勾選確認。'}
    if(-not $date){$message+=' 原貼文日期未取得，表單先填本次整理日期，請自行核對。'}
    $cover=[string]$meta['og:image'];if(-not (Test-FacebookUrl $cover -Image)){$cover=''}
    return @{title=$title;text=[string]$text;date=$date;cover=$cover;complete=$complete;message=$message}
}
