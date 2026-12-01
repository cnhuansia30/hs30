/* 番社參拾 管理程式
   直接透過 GitHub API 讀寫這個 repo 裡的 data/ 資料夾與 uploads/ 照片。
   不需要另外的伺服器；按「發布」會在 GitHub 上建立一次修改紀錄，GitHub Pages 隨後自動更新網站。 */
(function () {
  'use strict';

  var FILES = ['site', 'services', 'towns', 'videos', 'events', 'media', 'shanhaiji'];
  var GH = '/github';
  var USB = null;
  var auth = null;          // { owner, repo, token, branch }
  var state = {};           // 目前編輯中的資料
  var saved = {};           // 上次載入或發布時的資料（用來判斷有沒有修改）
  var shas = {};            // 載入時各檔案在 GitHub 上的版本
  var headSha = '';
  var uploads = [];         // GitHub 上已有的照片路徑
  var pending = {};         // 還沒發布的新照片：路徑 → { b64, url }
  var publishedImagePreviews = {}; // 本次工作階段的已發布新照片預覽，不寫入資料或瀏覽器儲存。
  var removed = {};         // 要刪除的照片
  var wp = { cats: null, tags: null };
  var tab = 'dashboard';
  var editing = null;       // { list: 'services', i: 0 }
  var pickerCb = null;
  var publishing = false;
  var uploading = false;
  var uploadReport = [];
  var detailState = {};
  var photoQuery = '';
  var pickerQuery = '';
  var previewPhotos = [], previewIndex = 0;

  /* ---------- 小工具 ---------- */

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function toast(msg, ms) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._h);
    t._h = setTimeout(function () { t.classList.remove('show'); }, ms || 2600);
  }
  function getPath(obj, path) {
    return path.split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, obj);
  }
  function setPath(obj, path, val) {
    var ks = path.split('.'), last = ks.pop();
    var o = ks.reduce(function (o, k) {
      if (o[k] == null) o[k] = /^\d+$/.test(k) ? [] : {};
      return o[k];
    }, obj);
    o[last] = val;
  }
  function today() { return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); }
  function fmtTime(iso) {
    var d = new Date(iso);
    return d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function b64ToText(b64) {
    var bin = atob(String(b64).replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }
  function imgSrc(value) {
    var path = ContentSettings.imagePath(value);
    return path && pending[path] ? pending[path].url : publishedImagePreviews[path] || path;
  }

  /* ---------- GitHub API ---------- */

  function gh(path, opts) {
    opts = opts || {};
    return fetch(GH + path, {
      method: opts.method || 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-USB-Session': USB.session,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    }).then(function (r) {
      if (r.status === 204) return null;
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          var e = new Error(data && data.message || ('HTTP ' + r.status));
          e.status = r.status;
          throw e;
        }
        return data;
      });
    });
  }
  function repoPath() { return '/repos/' + encodeURIComponent(auth.owner) + '/' + encodeURIComponent(auth.repo); }
  function ghError(e) {
    if (e.status === 401) return 'USB 授權已失效或過期。請結束管理程式，再執行「首次設定或更新授權.cmd」。';
    if (e.status === 403) return '權杖沒有權限。請確認權杖的 Contents 權限是「Read and write」，而且有選到這個 repo。';
    if (e.status === 404) return '找不到這個 repo，請確認帳號名稱、repo 名稱，以及權杖有選到這個 repo。';
    if (e.status === 409 || e.status === 422) return '有人剛好也在修改，請重新載入後再發布。';
    return '連線錯誤：' + e.message;
  }

  // 讀取 repo 目前的內容
  function loadAll() {
    return gh(repoPath()).then(function (repo) {
      auth.branch = repo.default_branch;
      return gh(repoPath() + '/git/ref/heads/' + encodeURIComponent(auth.branch));
    }).then(function (ref) {
      headSha = ref.object.sha;
      return gh(repoPath() + '/git/trees/' + headSha + '?recursive=1');
    }).then(function (tree) {
      shas = {};
      uploads = [];
      tree.tree.forEach(function (t) {
        if (t.type !== 'blob') return;
        if (/^data\/\w+\.json$/.test(t.path)) shas[t.path] = t.sha;
        if (/^uploads\/.+\.(jpe?g|png|gif|webp|avif|svg)$/i.test(t.path)) uploads.push(t.path);
      });
      uploads.sort().reverse();
      return Promise.all(FILES.map(function (f) {
        var p = 'data/' + f + '.json';
        if (!shas[p]) return f === 'site' ? Promise.reject(new Error('repo 裡找不到 data/site.json')) : Promise.resolve([]);
        return gh(repoPath() + '/git/blobs/' + shas[p]).then(function (b) { return JSON.parse(b64ToText(b.content)); });
      }));
    }).then(function (r) {
      FILES.forEach(function (f, i) { state[f] = r[i]; });
      saved = clone(state);
      normalize();   // 自動調整（例如舊版選單）會顯示成尚未發布的修改，按發布就會存回 GitHub
      pending = {};
      removed = {};
    });
  }

  // 補齊舊資料可能缺少的欄位
  function normalize() {
    var s = state.site;
    s.featuredStory=s.featuredStory||{show:false,reference:""};
    ContentSettings.applyDefaults(s);
    s.statistics = s.statistics || {show:false,historicalViews:0,label:'累計點閱',unit:'次點閱'};
    if (!s.statistics.mode) s.statistics.mode='combined';
    if (!Array.isArray(s.statistics.allowedHosts)) s.statistics.allowedHosts=[];
    if (s.statistics.inactiveHostText == null) s.statistics.inactiveHostText='此網域不記錄點閱；正式網站開放後開始計數。';
    if (!s.statistics.historicalLabel) s.statistics.historicalLabel='舊站累計';
    if (s.statistics.countEveryPageview == null) s.statistics.countEveryPageview=true;
    var icon = document.querySelector("#adminIcon"), iconPath = ContentSettings.imagePath(s.brand.icon);
    if (icon) { if (iconPath) { icon.setAttribute("href", iconPath); icon.removeAttribute("type"); } else icon.removeAttribute("href"); }
    ContentSettings.normalizeData(state);
    s.sections = s.sections || [];
    s.nav = s.nav || [];
    s.visit = s.visit || {};
    if (!Array.isArray(s.visit.closures)) s.visit.closures = [];
    s.visit.temporaryClosure = s.visit.temporaryClosure || {active:false,reason:''};
    s.shanhaiji = s.shanhaiji || {};
    s.hero = s.hero || {};
    s.aboutPage = s.aboutPage || {title: '關於我們',body: ''};
    s.aboutPage.featurePhotos=s.aboutPage.featurePhotos||[{image:'',alt:'',caption:''},{image:'',alt:'',caption:''},{image:'',alt:'',caption:''}];
    while (s.aboutPage.featurePhotos.length < 3) s.aboutPage.featurePhotos.push({image:'',alt:'',caption:''});
    s.aboutPage.milestones=s.aboutPage.milestones||[{year:'1937',title:'陳家古厝興建',text:''},{year:'2015',title:'修復完成，重新開放',text:''}];
    if (s.aboutPage.filmShow == null) s.aboutPage.filmShow = true;
    if (s.aboutPage.filmAlbum == null) s.aboutPage.filmAlbum = 'wp-378';
    if (s.aboutPage.filmTitle == null) s.aboutPage.filmTitle = '老屋裡的生活影像';
    if (s.aboutPage.filmSeconds == null) s.aboutPage.filmSeconds = 144;
    s.motion = s.motion || {};
    if (s.motion.serviceReveal == null) s.motion.serviceReveal = true;
    s.photoCollections = s.photoCollections || [];
    s.photoCollections.forEach(function (x) { x.gallery = x.gallery || []; });
    delete s.exploreImages;
    if (s.hero.illustrationLabels == null) s.hero.illustrationLabels = true;
    if (s.hero.lightEffects == null) s.hero.lightEffects = true;
    if (s.hero.sunStrength == null) s.hero.sunStrength = 170;
    if (s.hero.rayStrength == null) s.hero.rayStrength = 80;
    if (s.hero.sunDuration == null) s.hero.sunDuration = 11;
    if (s.hero.rayDuration == null) s.hero.rayDuration = 7;
    s.featuredCategories = s.featuredCategories || [];
    s.importedVideoPages = s.importedVideoPages || [];
    ['services', 'towns', 'videos', 'events', 'media', 'shanhaiji'].forEach(function (k) { if (!Array.isArray(state[k])) state[k] = []; });
    // 媒體報導改由管理程式管理：舊的「WordPress 分類」選單項目換成新的媒體報導頁
    s.nav.forEach(function (n) { if (n.type === 'category' && n.target === '媒體報導') { n.type = 'media'; delete n.target; } });
    s.sections.forEach(function (x) { if (x.key === 'media') delete x.category; });
    s.featuredCategories = s.featuredCategories.filter(function (c) { return c !== '媒體報導'; });
    migrateLayout(s);
    ensureFeaturedSection(s);
    ensureOpeningIntro(s);
    ensureLifeFilmSection(s);
    s.featuredStory.show=s.sections.filter(function(x){return x.key==='featured';})[0].show;
    state.services.concat(state.towns, state.shanhaiji).forEach(function (x) { x.gallery = x.gallery || []; });
    // 舊版資料沒有「媒體報導」段落時補上
    if (!s.sections.some(function (x) { return x.key === 'media'; })) {
      var at = s.sections.map(function (x) { return x.key; }).indexOf('posts') + 1;
      s.sections.splice(at || s.sections.length, 0, { key: 'media', show: true, title: '媒體報導', intro: '', count: 3 });
    }
  }

  // 首頁精簡版（版面第 2 版）：和網站 app.js 的 migrateLayout 相同
  function migrateLayout(s) {
    if ((s.layoutVersion || 1) === 2) {
      // 第 3 版：首頁最上面加一段開場短文
      if (!s.sections.some(function (x) { return x.key === 'about'; })) s.sections.unshift({ key: 'about', show: true, title: '關於番社參拾', intro: '' });
      s.layoutVersion = 3;
      return;
    }
    if ((s.layoutVersion || 1) >= 3) return;
    var old = {};
    (s.sections || []).forEach(function (x) { old[x.key] = x; });
    var def = [
      ['services', true, '協會的服務', '以陳家古厝為據點，提供導覽、展覽、課程與市集。'],
      ['booking', true, '預約與詢問', '團體導覽與手作課程請先預約。'],
      ['events', true, '近期活動', ''],
      ['explore', true, '探索更多', ''],
      ['posts', false, '活動紀錄與在地觀察', ''], ['media', false, '媒體報導', ''], ['towns', false, '小鎮社區人文', ''],
      ['shanhaiji', false, '《山海集》', ''], ['videos', false, '影片精選', ''], ['visit', false, '到訪陳家古厝', ''],
    ];
    s.sections = def.map(function (d) {
      var o = old[d[0]] || {};
      var x = { key: d[0], show: d[1], title: o.title || d[2], intro: o.intro != null && o.intro !== '' ? o.intro : d[3] };
      if (d[0] === 'media') x.count = o.count || 3;
      return x;
    });
    s.layoutVersion = 2;
    migrateLayout(s);
  }

  function isDirty() {
    return JSON.stringify(state) !== JSON.stringify(saved) || Object.keys(pending).length > 0 || Object.keys(removed).length > 0;
  }
  function markDirty() {
    var d = isDirty();
    $('#dirty').hidden = !d;
    $('#publishBtn').disabled = publishing || uploading || fbBusy || !d;
    $('#logoutBtn').disabled = publishing || uploading || fbBusy;
  }

  /* ---------- 發布 ---------- */

  function validate() {
    var errs = VisitHours.validate(state.site.visit || {});
    ['services', 'towns', 'media', 'shanhaiji'].forEach(function (k) {
      var name = { services: '服務', towns: '社區', media: '媒體報導', shanhaiji:'山海集' }[k];
      var seen = {};
      state[k].forEach(function (x, i) {
        if (!x.title) errs.push(name + '第 ' + (i + 1) + ' 項沒有名稱。');
        x.slug = (x.slug || x.title || '').trim();
        if (seen[x.slug]) errs.push(name + '「' + x.title + '」的網址代稱和其他項目重複。');
        seen[x.slug] = 1;
      });
    });
    state.events.forEach(function (e, i) {
      if (!e.title) errs.push('第 ' + (i + 1) + ' 個活動沒有名稱。');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date || '')) errs.push('活動「' + (e.title || i + 1) + '」的日期沒有填。');
      if (e.end && e.end < e.date) errs.push('活動「' + e.title + '」的結束日期早於開始日期。');
    });
    state.videos.forEach(function (v, i) {
      if (!/(youtu\.be\/|v=|embed\/|shorts\/|live\/)[\w-]{11}/.test(v.url || '')) errs.push('第 ' + (i + 1) + ' 部影片的 YouTube 網址看不懂。');
    });
    ContentSettings.normalizeData(state);
    var historical = Number(state.site.statistics.historicalViews);
    if (!Number.isSafeInteger(historical) || historical < 0) errs.push('歷史點閱數必須是零或正整數。');
    (state.site.aboutPage.milestones||[]).forEach(function(m){if(m.href&&!ContentSettings.linkPath(m.href))errs.push('年份 '+m.year+' 的文章連結格式無效。');});
    return errs.concat(ContentSettings.imageIssues(state));
  }

  function publish() {
    if (publishing || uploading || !isDirty()) return;
    syncRich();
    var errs = validate();
    if (errs.length) {
      showDialog('還不能發布', '<p>請先修正以下問題：</p><ul>' + errs.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>');
      return;
    }
    publishing = true;
    $('#main').inert = true;
    $('#tabs').inert = true;
    $('#logoutBtn').disabled = true;
    var btn = $('#publishBtn');
    btn.disabled = true;
    btn.textContent = '發布中…';
    var changed = FILES.filter(function (f) { return JSON.stringify(state[f]) !== JSON.stringify(saved[f]); });
    var cur, tree;
    gh(repoPath() + '/git/ref/heads/' + encodeURIComponent(auth.branch)).then(function (ref) {
      cur = ref.object.sha;
      if (cur === headSha) return null;
      // 其他人在你載入之後也發布過：檢查是不是改到同一個檔案
      return gh(repoPath() + '/git/trees/' + cur + '?recursive=1').then(function (t) {
        var clash = changed.filter(function (f) {
          var p = 'data/' + f + '.json';
          var now = t.tree.filter(function (x) { return x.path === p; })[0];
          return (now && now.sha) !== shas[p];
        });
        if (clash.length) {
          var e = new Error('conflict');
          e.conflict = clash;
          throw e;
        }
      });
    }).then(function () {
      return gh(repoPath() + '/git/commits/' + cur);
    }).then(function (commit) {
      var entries = changed.map(function (f) {
        return { path: 'data/' + f + '.json', mode: '100644', type: 'blob', content: JSON.stringify(state[f], null, 1) + '\n' };
      });
      var blobJobs = Object.keys(pending).map(function (p) {
        return gh(repoPath() + '/git/blobs', { method: 'POST', body: { content: pending[p].b64, encoding: 'base64' } }).then(function (b) {
          entries.push({ path: p, mode: '100644', type: 'blob', sha: b.sha });
        });
      });
      Object.keys(removed).forEach(function (p) { entries.push({ path: p, mode: '100644', type: 'blob', sha: null }); });
      return Promise.all(blobJobs).then(function () {
        return gh(repoPath() + '/git/trees', { method: 'POST', body: { base_tree: commit.tree.sha, tree: entries } });
      });
    }).then(function (t) {
      tree = t;
      var what = changed.map(function (f) { return { site: '網站設定', services: '服務', towns: '社區', videos: '影片', events: '活動', media: '媒體報導', shanhaiji:'山海集' }[f]; });
      if (Object.keys(pending).length) what.push('照片 ' + Object.keys(pending).length + ' 張');
      if (Object.keys(removed).length) what.push('刪除照片 ' + Object.keys(removed).length + ' 張');
      return gh(repoPath() + '/git/commits', { method: 'POST', body: { message: '管理程式：更新' + what.join('、'), tree: tree.sha, parents: [cur] } });
    }).then(function (c) {
      return gh(repoPath() + '/git/refs/heads/' + encodeURIComponent(auth.branch), { method: 'PATCH', body: { sha: c.sha } }).then(function () { return c; });
    }).then(function (c) {
      headSha = c.sha;
      tree.tree.forEach(function (t) { if (/^data\//.test(t.path)) shas[t.path] = t.sha; });
      Object.keys(pending).forEach(function (p) { publishedImagePreviews[p]=pending[p].url; if (uploads.indexOf(p) < 0) uploads.unshift(p); });
      Object.keys(removed).forEach(function(p){delete publishedImagePreviews[p];});
      uploads = uploads.filter(function (p) { return !removed[p]; });
      saved = clone(state);
      pending = {};
      removed = {};
      markDirty();
      render();
      showDialog('已發布', '<p class="notice ok">修改已存到 GitHub。網站通常在 1 到 2 分鐘內更新。</p><p id="buildStatus" class="muted">正在確認網站更新進度…</p>');
      watchBuild(c.sha);
    }).catch(function (e) {
      if (e.conflict) {
        showDialog('無法發布', '<p class="notice bad">你載入資料之後，有其他人也修改並發布了同樣的項目。為了不蓋掉對方的修改，這次沒有發布。</p>' +
          '<p>請先把你的修改記下來，按下面的按鈕重新載入最新資料，再改一次。</p><button class="btn primary" type="button" data-act="reload">重新載入最新資料</button>');
      } else {
        showDialog('發布失敗', '<p class="notice bad">' + esc(ghError(e)) + '</p><p>你的修改還在，可以再按一次發布。</p>');
      }
    }).then(function () {
      publishing = false;
      $('#main').inert = false;
      $('#tabs').inert = false;
      $('#logoutBtn').disabled = false;
      btn.textContent = '發布';
      markDirty();
    });
  }

  // 顯示 GitHub Pages 更新進度（權杖沒有 Pages 權限時略過）
  function watchBuild(sha) {
    var tries = 0;
    (function poll() {
      var el = $('#buildStatus');
      if (!el) return;
      gh(repoPath() + '/pages/builds/latest').then(function (b) {
        if (b.commit === sha && b.status === 'built') { el.textContent = '網站已更新完成。'; el.className = 'notice ok'; return; }
        if (b.commit === sha && b.status === 'errored') { el.textContent = '網站更新失敗，請到 GitHub 的 Actions 頁面查看。'; el.className = 'notice bad'; return; }
        el.textContent = '網站更新中…';
        if (++tries < 40) setTimeout(poll, 5000);
      }).catch(function () { el.textContent = '（無法取得更新進度，稍等一兩分鐘後重新整理網站即可。）'; });
    })();
  }

  /* ---------- 照片 ---------- */

  var PHOTO_LIMIT = 300000, TRANSPARENT_LIMIT = 1000000, SOURCE_LIMIT = 20000000;
  function dataBytes(data) { var b = data.split(',')[1] || ''; return Math.floor(b.length * 3 / 4) - (/==$/.test(b) ? 2 : /=$/.test(b) ? 1 : 0); }
  function fileSize(bytes) { return bytes < 1000000 ? Math.ceil(bytes / 1000) + ' KB' : (bytes / 1000000).toFixed(1) + ' MB'; }
  function resizeImage(file) {
    return new Promise(function (ok, fail) {
      if (!file.size || file.size > SOURCE_LIMIT) { fail(new Error('「' + file.name + '」原始檔必須介於 1 byte 至 20 MB，請先縮小。')); return; }
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        URL.revokeObjectURL(url);
        try {
          var w = im.naturalWidth, h = im.naturalHeight;
          if (!w || !h || w * h > 40000000) throw new Error('圖片尺寸過大或無法辨識，請先縮至 4,000 萬像素以內。');
          var k = Math.min(1, 1600 / Math.max(w,h));
          var c = document.createElement('canvas'); c.width = Math.max(1,Math.round(w*k)); c.height = Math.max(1,Math.round(h*k));
          var ctx = c.getContext('2d'); ctx.drawImage(im,0,0,c.width,c.height);
          // Detect actual transparency: opaque PNG/WebP photos also use JPEG compression.
          var rgba = ctx.getImageData(0,0,c.width,c.height).data, alpha = false;
          for (var i=3;i<rgba.length;i+=4) { if (rgba[i] < 255) { alpha = true; break; } }
          var limit = alpha ? TRANSPARENT_LIMIT : PHOTO_LIMIT;
          for (var step=0;step<14;step++) {
            var qualities = alpha ? [1] : [0.84,0.74,0.64];
            for (var q=0;q<qualities.length;q++) {
              var data = c.toDataURL(alpha ? 'image/png' : 'image/jpeg',qualities[q]);
              if (dataBytes(data) <= limit) { ok(data); return; }
            }
            var width = Math.floor(c.width*0.8), height = Math.floor(c.height*0.8);
            if (Math.min(width,height) < 240) break;
            c.width = width; c.height = height; ctx.drawImage(im,0,0,width,height);
          }
          throw new Error('壓縮後仍超過' + (alpha ? '透明圖片 1 MB' : '一般照片 300 KB') + '，請先縮小再上傳。');
        } catch (e) { fail(new Error('「' + file.name + '」：' + e.message)); }
      };
      im.onerror = function () { URL.revokeObjectURL(url); fail(new Error('「' + file.name + '」無法讀取，請使用瀏覽器可讀取的 JPG、PNG 或 WebP。')); };
      im.src = url;
    });
  }
  function uploadReportHtml() {
    return uploadReport.length ? '<details class="notice"><summary>照片處理結果（' + uploadReport.length + ' 張）</summary><ul>' + uploadReport.map(function(x) {return '<li>' + esc(x.name) + '：' + fileSize(x.before) + ' → ' + fileSize(x.after) + (x.alpha ? '（保留透明背景）' : '（一般照片，300 KB 內）') + '</li>';}).join('') + '</ul></details>' : '';
  }
  function addUploads(files) {
    if (uploading || publishing) return Promise.reject(new Error('正在處理照片或發布，請稍候。'));
    var list = Array.prototype.slice.call(files);
    if (!list.length) return Promise.resolve([]);
    var oversized = list.filter(function(f) {return !f.size || f.size > SOURCE_LIMIT;});
    if (oversized.length) return Promise.reject(new Error('「' + oversized[0].name + '」原始檔必須介於 1 byte 至 20 MB，這批照片尚未加入。'));
    uploading = true; markDirty(); $('#logoutBtn').disabled = true;
    $$('input[type=file]').forEach(function(e) {e.disabled=true;});
    toast('正在縮圖壓縮，完成後才會加入照片庫…',60000);
    var staged = [], report = [], d = new Date(Date.now()+8*3600e3).toISOString();
    var dir = 'uploads/' + d.slice(0,4) + '/' + d.slice(5,7) + '/';
    // Process sequentially to avoid decoding many large images at once.
    var job = list.reduce(function(chain,f,i) {
      return chain.then(function() {return resizeImage(f);}).then(function(data) {
        var alpha = data.indexOf('data:image/png;') === 0;
        var path = dir + d.slice(0,10).replace(/-/g,'') + '-' + d.slice(11,19).replace(/:/g,'') + '-' + i + Math.random().toString(36).slice(2,6) + (alpha ? '.png' : '.jpg');
        staged.push({path:path,b64:data.split(',')[1],url:data});
        report.push({name:f.name,before:f.size,after:dataBytes(data),alpha:alpha});
      });
    },Promise.resolve()).then(function() {
      staged.forEach(function(x) {pending[x.path]={b64:x.b64,url:x.url};});
      uploadReport = report;
      return staged.map(function(x) {return x.path;});
    });
    function finish() { uploading=false; $('#logoutBtn').disabled=false; $$('input[type=file]').forEach(function(e) {e.disabled=false;e.value='';}); markDirty(); }
    return job.then(function(paths) { finish(); return paths; },function(err) { finish(); throw new Error(err.message + ' 這批照片未加入，可修正後重試。'); });
  }
  function allImages() {
    return Object.keys(pending).concat(uploads.filter(function (p) { return !removed[p]; }));
  }
  function openPicker(cb, multi) {
    pickerGeneration++;
    pickerCb = cb;
    var dlg = $('#picker');
    dlg.dataset.multi = multi ? '1' : '';
    pickerSelected=[];$('#pickerFile').multiple=!!multi;
    pickerQuery = '';
    $('#pickerSearch').value = '';
    drawPickerLib();
    dlg.showModal();
  }
  function drawPickerLib() {
    var list = allImages();
    $('#pickerLib').innerHTML = list.length
      ? list.map(function (p) { return '<button type="button" aria-label="選擇照片 ' + esc(p.split('/').pop()) + '" title="' + esc(p) + '" data-photo-name="' + esc(p) + '" data-pick="' + esc(p) + '"><img src="' + esc(imgSrc(p)) + '" alt="" loading="lazy">' + (pending[p] ? '<figcaption>尚未發布</figcaption>' : '') + '</button>'; }).join('')
      : '<p class="muted">照片庫還是空的，按「上傳新照片」加入。</p>';
    var oldReport = $('#picker .upload-report'); if (oldReport) oldReport.remove();
    if (uploadReport.length) $('#pickerLib').insertAdjacentHTML('beforebegin', '<div class="upload-report">' + uploadReportHtml() + '</div>');
    filterPhotos('picker');
    updatePickerSelection();
  }
  function usedImages() { return imageReferences(); }

  /* ---------- 內文編輯器 ---------- */

  var ALLOWED = { P: [], H2: [], H3: [], H4: [], STRONG: [], B: [], EM: [], I: [], U: [], A: ['href', 'target'], UL: [], OL: [], LI: [], BLOCKQUOTE: [], BR: [], HR: [],
    DIV:['data-image-columns','data-image-gap','class'], IMG: ['src', 'alt','width','height','class'], FIGURE: ['data-image-width','data-image-align','class'], FIGCAPTION: [], IFRAME: ['src', 'allowfullscreen', 'title'], TABLE: [], THEAD: [], TBODY: [], TR: [], TD: ['colspan', 'rowspan'], TH: ['colspan', 'rowspan'] };
  function sanitize(html) {
    var t = document.createElement('template');
    t.innerHTML = html || '';
    (function walk(node) {
      Array.prototype.slice.call(node.childNodes).forEach(function (n) {
        if (n.nodeType === 8) { n.remove(); return; }
        if (n.nodeType !== 1) return;
        var tag = n.tagName;
        if (/^(SCRIPT|STYLE|NOSCRIPT|OBJECT|EMBED|FORM|INPUT|BUTTON|SELECT|TEXTAREA|META|LINK)$/.test(tag)) { n.remove(); return; }
        walk(n);
        if (tag === 'IFRAME' && !/^https:\/\/(www\.)?(youtube\.com|youtube-nocookie\.com|player\.vimeo\.com|www\.google\.com\/maps)\//.test(n.getAttribute('src') || '')) { n.remove(); return; }
        var imageRow=tag==='DIV'&&/^(2|3|mosaic)$/.test(n.getAttribute('data-image-columns')||'');
        var galleryDiv=tag==='DIV'&&/(^|\s)(wp-block-gallery|gallery|tiled-gallery|gallery-row|gallery-group|tiled-gallery__col|tiled-gallery-item)(\s|$)/.test(n.className||'');
        if ((tag === 'DIV'&&!imageRow&&!galleryDiv) || tag === 'SPAN' || tag === 'SECTION' || tag === 'FONT' || !ALLOWED[tag]) {
          // 不支援的標籤只保留裡面的文字；區塊型的換成段落
          if (tag === 'DIV' && !n.querySelector('p,h2,h3,h4,ul,ol,figure,blockquote,table,iframe,div')) {
            var p = document.createElement('p');
            while (n.firstChild) p.appendChild(n.firstChild);
            n.replaceWith(p);
          } else {
            while (n.firstChild) n.parentNode.insertBefore(n.firstChild, n);
            n.remove();
          }
          return;
        }
        Array.prototype.slice.call(n.attributes).forEach(function (a) {
          if (ALLOWED[tag].indexOf(a.name) < 0 || /^\s*javascript:/i.test(a.value)) {n.removeAttribute(a.name);return;}
          if(a.name==='data-image-gap'&&!/^(4|8|16)$/.test(a.value))n.removeAttribute(a.name);
          if(a.name==='data-image-columns'&&!/^(2|3|mosaic)$/.test(a.value))n.removeAttribute(a.name);
          if(a.name==='data-image-width'&&(!/^[0-9]+$/.test(a.value)||+a.value<20||+a.value>100||+a.value%5))n.removeAttribute(a.name);
          if(a.name==='data-image-align'&&!/^(left|center|right)$/.test(a.value))n.removeAttribute(a.name);
          if((a.name==='width'||a.name==='height')&&!/^[1-9][0-9]{0,4}$/.test(a.value))n.removeAttribute(a.name);
          if(a.name==='class'){
            var classes=a.value.split(/\s+/).filter(function(c){return /^(wp-block-gallery|wp-block-image|gallery|tiled-gallery|gallery-row|gallery-group|gallery-item|gallery-icon|tiled-gallery__col|tiled-gallery-item|blocks-gallery-grid|blocks-gallery-item|has-nested-images|is-layout-flex|is-layout-constrained|columns-[1-6]|alignleft|alignright|aligncenter|size-large|size-full)$/.test(c);});
            if(classes.length)n.setAttribute('class',classes.join(' '));else n.removeAttribute('class');
          }
        });
      });
    })(t.content);
    var d = document.createElement('div');
    d.appendChild(t.content);
    return d.innerHTML.replace(/<p>(\s|&nbsp;|<br>)*<\/p>/g, '').trim();
  }
  var selectedRichImage = null, selectedRichEditor = null, pickerSelected = [], pickerGeneration = 0;
  function imageToolsHtml() {
    return '<div class="rich-image-tools" hidden role="group" aria-label="圖片編輯與排版">'+
      '<div class="image-tool-actions"><strong>圖片設定</strong><button type="button" data-image-act="replace">更換照片</button><button type="button" data-image-act="delete">移除此圖</button><button type="button" data-image-act="close">收起</button></div>'+
      '<div class="image-tool-grid"><label>顯示寬度 <output data-image-output>100%</output><input type="range" min="20" max="100" step="5" value="100" data-image-field="width"></label>'+
      '<label>對齊<select data-image-field="align"><option value="left">靠左</option><option value="center">置中</option><option value="right">靠右</option></select></label>'+
      '<label>替代文字<input type="text" data-image-field="alt" placeholder="描述照片內容"></label><label>照片下方說明<input type="text" data-image-field="caption" placeholder="選填"></label></div>'+
      '<div class="image-tool-actions"><button type="button" data-image-act="combine">與下一張並排</button><span data-image-row-tools hidden><label>排列<select data-image-field="columns"><option value="mosaic">自動拼貼</option><option value="2">2 張</option><option value="3">3 張</option></select></label><label>間距<select data-image-field="gap"><option value="">預設</option><option value="4">小</option><option value="8">中</option><option value="16">大</option></select></label><button type="button" data-image-act="add">加入同列</button><button type="button" data-image-act="previous">往前移</button><button type="button" data-image-act="next">往後移</button><button type="button" data-image-act="split">拆成單張</button></span></div>'+
      '<p class="hint">此處調整文章顯示尺寸，不修改原始檔；手機會自動調整寬度與欄數。點文字即可繼續編輯。</p></div>';
  }
  function clearRichImageSelection() {
    $$('[data-editor-selected]').forEach(function(image){image.removeAttribute('data-editor-selected');});
    $$('.rich-image-tools').forEach(function(tools){tools.hidden=true;});
    selectedRichImage = selectedRichEditor = null;
  }
  function selectedImageRow() {return selectedRichImage && selectedRichImage.closest('[data-image-columns]');}
  function imageFigure(image) {
    var figure=image.closest('figure');
    return figure && $$('img',figure).length===1 && !figure.hasAttribute('data-image-columns') ? figure : null;
  }
  function ensureImageFigure(image) {
    var existing=imageFigure(image);if(existing)return existing;
    var block=image.parentElement.tagName==='A'?image.parentElement:image;
    var figure=document.createElement('figure'),paragraph=block.closest('p');
    if(paragraph && selectedRichEditor.contains(paragraph)){
      var after=document.createRange();after.setStartAfter(block);after.setEnd(paragraph,paragraph.childNodes.length);
      var tail=paragraph.cloneNode(false);tail.appendChild(after.extractContents());
      block.remove();paragraph.after(figure);figure.appendChild(block);
      if(tail.textContent.trim()||tail.querySelector('img,iframe'))figure.after(tail);
      if(!paragraph.textContent.trim()&&!paragraph.querySelector('img,iframe'))paragraph.remove();
    }else{block.before(figure);figure.appendChild(block);}
    return figure;
  }
  function adjacentImage(image) {
    var block=imageFigure(image)||image.closest('p')||image;
    var next=block.nextSibling;
    while(next&&((next.nodeType===3&&!next.textContent.trim())||(next.nodeType===1&&next.tagName==='P'&&!next.textContent.trim()&&!next.querySelector('img,iframe'))))next=next.nextSibling;
    if(!next||next.nodeType!==1)return null;
    if(next.tagName==='IMG')return next;
    var images=$$('img',next);
    if(images.length!==1||!['FIGURE','P','A'].includes(next.tagName))return null;
    if(next.tagName==='P'&&next.textContent.trim())return null;
    return images[0];
  }
  function updateRichImageTools() {
    if(!selectedRichImage||!selectedRichImage.isConnected||!selectedRichEditor||!selectedRichEditor.isConnected){clearRichImageSelection();return;}
    var image=selectedRichImage,figure=imageFigure(image),row=selectedImageRow(),tools=$('.rich-image-tools',selectedRichEditor.closest('.rich-wrap'));
    tools.hidden=false;
    var width=figure&&figure.getAttribute('data-image-width')||'100';
    $('[data-image-field="width"]',tools).value=width;
    $('[data-image-field="width"]',tools).disabled=!!row;
    $('[data-image-output]',tools).textContent=row?'由圖列自動分配':width+'%';
    $('[data-image-field="align"]',tools).value=figure&&figure.getAttribute('data-image-align')||'left';
    $('[data-image-field="align"]',tools).disabled=!!row;
    $('[data-image-field="alt"]',tools).value=image.alt||'';
    $('[data-image-field="caption"]',tools).value=figure&&$('figcaption',figure)?$('figcaption',figure).textContent:'';
    $('[data-image-row-tools]',tools).hidden=!row;
    $('[data-image-act="combine"]',tools).hidden=!!row;
    $('[data-image-act="combine"]',tools).disabled=!adjacentImage(image);
    if(row){
      $('[data-image-field="columns"]',tools).value=row.getAttribute('data-image-columns');
      $('[data-image-field="gap"]',tools).value=row.getAttribute('data-image-gap')||'';
      $('[data-image-act="previous"]',tools).disabled=!figure.previousElementSibling;
      $('[data-image-act="next"]',tools).disabled=!figure.nextElementSibling;
    }
  }
  function selectRichImage(image) {
    clearRichImageSelection();selectedRichImage=image;selectedRichEditor=image.closest('[data-rich]');
    image.setAttribute('data-editor-selected','true');updateRichImageTools();
  }
  function saveImageEdit() {
    if(!selectedRichEditor||!selectedRichEditor.isConnected)return;
    setPath(state,selectedRichEditor.getAttribute('data-rich'),richValue(selectedRichEditor));markDirty();
  }
  function clearOldImageSize(image,figure) {
    [image,figure].forEach(function(e){e.removeAttribute('width');e.removeAttribute('height');['width','height','max-width','min-width','float','margin-left','margin-right'].forEach(function(key){e.style.removeProperty(key);});['alignleft','alignright','aligncenter'].forEach(function(key){e.classList.remove(key);});});
  }
  function editImageField(control) {
    if(!selectedRichImage||!selectedRichImage.isConnected)return;
    var field=control.dataset.imageField,image=selectedRichImage;
    if(field==='alt')image.alt=control.value;
    else if(field==='gap'){var group=selectedImageRow();if(group){if(['4','8','16'].includes(control.value))group.setAttribute('data-image-gap',control.value);else if(control.value==='')group.removeAttribute('data-image-gap');}}
    else if(field==='columns'){var row=selectedImageRow();if(row&&['2','3','mosaic'].includes(control.value))row.setAttribute('data-image-columns',control.value);}
    else {
      var figure=ensureImageFigure(image);
      if(field==='caption'){
        var cap=$('figcaption',figure);
        if(control.value){if(!cap){cap=document.createElement('figcaption');figure.appendChild(cap);}cap.textContent=control.value;}
        else if(cap)cap.remove();
      }else if(field==='width'){
        var width=+control.value;if(width>=20&&width<=100&&width%5===0){clearOldImageSize(image,figure);figure.setAttribute('data-image-width',width);$('[data-image-output]',control.closest('.rich-image-tools')).textContent=width+'%';}
      }else if(field==='align'&&['left','center','right'].includes(control.value)){clearOldImageSize(image,figure);figure.setAttribute('data-image-align',control.value);}
    }
    saveImageEdit();
  }
  function createImageFigure(path) {
    var figure=document.createElement('figure'),image=document.createElement('img');
    image.src=imgSrc(path);image.setAttribute('data-path',path);image.alt='';figure.appendChild(image);return figure;
  }
  function tidyImageRow(row) {
    if(!row||!row.isConnected)return;
    if(row.children.length===1)row.replaceWith(row.firstElementChild);
    else if(!row.children.length)row.remove();
  }
  function imageAction(action) {
    if(action==='close'){clearRichImageSelection();return;}
    if(!selectedRichImage||!selectedRichImage.isConnected)return;
    var image=selectedRichImage,ed=selectedRichEditor,row=selectedImageRow();
    if(action==='replace'){
      openPicker(function(paths){if(!image.isConnected)return;image.src=imgSrc(paths[0]);image.setAttribute('data-path',paths[0]);saveImageEdit();updateRichImageTools();});return;
    }
    if(action==='delete'){
      if(!confirm('移除此處的照片？照片庫的原始檔案會保留。'))return;
      var figure=imageFigure(image),anchor=image.parentElement.tagName==='A'?image.parentElement:image;
      if(figure)figure.remove();else anchor.remove();tidyImageRow(row);saveImageEdit();clearRichImageSelection();return;
    }
    if(action==='combine'){
      var nextImage=adjacentImage(image);if(!nextImage){toast('下一個區塊不是照片；可使用「插入多圖列」選擇照片。');return;}
      var first=ensureImageFigure(image),second=ensureImageFigure(nextImage);
      var group=document.createElement('div');group.setAttribute('data-image-columns','2');first.before(group);group.append(first,second);
    }else if(action==='add'&&row){
      openPicker(function(paths){if(!row.isConnected)return;paths.forEach(function(p){row.appendChild(createImageFigure(p));});saveImageEdit();updateRichImageTools();},true);return;
    }else if(action==='split'&&row){
      while(row.firstChild)row.before(row.firstChild);row.remove();
    }else if((action==='previous'||action==='next')&&row){
      var figure=imageFigure(image),sibling=action==='previous'?figure.previousElementSibling:figure.nextElementSibling;
      if(sibling){if(action==='previous')sibling.before(figure);else sibling.after(figure);}
    }
    saveImageEdit();updateRichImageTools();
  }
  function insertImageContent(ed,paths,columns) {
    if(!ed.isConnected)return;
    restoreRange(ed);
    var holder=document.createElement('div');
    if(columns){var row=document.createElement('div');row.setAttribute('data-image-columns',String(columns));paths.forEach(function(p){row.appendChild(createImageFigure(p));});holder.appendChild(row);}
    else paths.forEach(function(p){holder.appendChild(createImageFigure(p));});
    document.execCommand('insertHTML',false,holder.innerHTML+'<p><br></p>');
    setPath(state,ed.getAttribute('data-rich'),richValue(ed));markDirty();
    var images=$$('img',ed);if(images.length)selectRichImage(images[images.length-1]);
  }
  function updatePickerSelection() {
    var multi=$('#picker').dataset.multi==='1';$('#pickerSelection').hidden=!multi;
    $('#pickerSelectionCount').textContent='已選 '+pickerSelected.length+' 張（依點選順序）';
    $('#pickerConfirm').disabled=!pickerSelected.length;
    $$('#pickerLib [data-pick]').forEach(function(b){if(multi)b.setAttribute('aria-pressed',pickerSelected.indexOf(b.dataset.pick)>=0?'true':'false');else b.removeAttribute('aria-pressed');});
  }
  function finishPicker(paths) {
    var callback=pickerCb;pickerCb=null;$('#picker').close();if(callback)callback(paths);
  }

  function richHtml(path) {
    var v = getPath(state, path) || '';
    // 編輯器裡顯示尚未發布的照片
    var shownHtml = v.replace(/src="(uploads\/[^"]+)"/g, function (m, p) { return 'src="' + imgSrc(p) + '" data-path="' + p + '"'; });
    return '<div class="rich-wrap"><div class="rich-bar" role="toolbar" aria-label="格式">' +
      '<button type="button" data-cmd="h2">大標題</button><button type="button" data-cmd="h3">小標題</button><button type="button" data-cmd="p">內文</button>' +
      '<button type="button" data-cmd="bold"><b>粗體</b></button><button type="button" data-cmd="ul">項目清單</button><button type="button" data-cmd="ol">編號清單</button>' +
      '<button type="button" data-cmd="quote">引言</button><button type="button" data-cmd="link">連結</button><button type="button" data-cmd="unlink">移除連結</button>' +
      '<button type="button" data-cmd="image">插入照片</button><button type="button" data-cmd="imageRow">插入多圖列</button><button type="button" data-cmd="imageMosaic">插入拼貼相簿</button><button type="button" data-cmd="video">插入 YouTube</button><button type="button" data-cmd="clear">清除格式</button>' + imageToolsHtml() + '</div>' +
      '<div class="rich" contenteditable="true" data-rich="' + esc(path) + '">' + shownHtml + '</div></div>';
  }
  function richValue(el) {
    var c = el.cloneNode(true);
    $$('[data-editor-selected]',c).forEach(function(image){image.removeAttribute('data-editor-selected');});
    if(el._richInitialHTML!=null&&c.innerHTML===el._richInitialHTML)return el._richInitialValue;
    $$('img[data-path]', c).forEach(function (im) { im.setAttribute('src', im.getAttribute('data-path')); im.removeAttribute('data-path'); });
    return sanitize(c.innerHTML);
  }
  function syncRich() {
    $$('[data-rich]').forEach(function (el) { setPath(state, el.getAttribute('data-rich'), richValue(el)); });
  }
  var lastRange = null;
  document.addEventListener('selectionchange', function () {
    var s = window.getSelection();
    if (s.rangeCount && s.anchorNode && s.anchorNode.parentElement && s.anchorNode.parentElement.closest('.rich')) lastRange = s.getRangeAt(0).cloneRange();
  });
  function restoreRange(ed) {
    ed.focus();
    if (lastRange && ed.contains(lastRange.startContainer)) {
      var s = window.getSelection();
      s.removeAllRanges();
      s.addRange(lastRange);
    }
  }
  function richCommand(btn) {
    var ed = btn.closest('.rich-wrap').querySelector('.rich');
    var cmd = btn.getAttribute('data-cmd');
    restoreRange(ed);
    var exec = function (c, v) { document.execCommand(c, false, v); };
    if (cmd === 'h2' || cmd === 'h3' || cmd === 'p') exec('formatBlock', cmd === 'p' ? 'P' : cmd.toUpperCase());
    else if (cmd === 'bold') exec('bold');
    else if (cmd === 'ul') exec('insertUnorderedList');
    else if (cmd === 'ol') exec('insertOrderedList');
    else if (cmd === 'quote') exec('formatBlock', 'BLOCKQUOTE');
    else if (cmd === 'unlink') exec('unlink');
    else if (cmd === 'clear') { exec('removeFormat'); exec('formatBlock', 'P'); }
    else if (cmd === 'link') {
      var u = window.prompt('連結網址（https:// 開頭）：', 'https://');
      if (u && /^(https?:|mailto:|tel:|\?|\.\/)/.test(u)) exec('createLink', u);
    } else if (cmd === 'image' || cmd === 'imageRow' || cmd === 'imageMosaic') {
      openPicker(function(paths){insertImageContent(ed,paths,cmd==='imageMosaic'?'mosaic':cmd==='imageRow'?2:null);},true);
      return;
    } else if (cmd === 'video') {
      var v = window.prompt('YouTube 影片網址：');
      var id = v && (v.match(/(?:youtu\.be\/|v=|embed\/|shorts\/|live\/)([\w-]{11})/) || [])[1];
      if (id) exec('insertHTML', '<p><iframe src="https://www.youtube-nocookie.com/embed/' + id + '" allowfullscreen title="YouTube 影片"></iframe></p><p><br></p>');
      else if (v) toast('看不懂這個 YouTube 網址');
    }
    setPath(state, ed.getAttribute('data-rich'), richValue(ed));
    markDirty();
  }

  /* ---------- WordPress（相關文章的分類、標籤） ---------- */

  function wpApi(path) {
    return fetch('https://public-api.wordpress.com/wp/v2/sites/' + state.site.wordpressSite + '/' + path).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function loadWpLists() {
    if (wp.cats) return;
    wp.cats = [];
    wp.tags = [];
    wpApi('categories?per_page=100&_fields=name,slug,count').then(function (l) {
      wp.cats = l.filter(function (c) { return c.count > 0; }).map(function (c) { return c.name.replace(/&amp;/g, '&'); });
      if (editing) render();
    }).catch(function () {});
    wpApi('tags?per_page=100&orderby=count&order=desc&_fields=name,slug').then(function (l) {
      wp.tags = l.map(function (t) { var s = t.slug; try { s = decodeURIComponent(s); } catch (e) { /* 保留 */ } return { name: t.name.replace(/&amp;/g, '&'), slug: s }; });
      if (editing) render();
    }).catch(function () {});
  }

  /* ---------- 畫面 ---------- */

  var TABS = [
    ['dashboard','工作入口'], ['sep','內容管理'],
    ['services', '協會服務'], ['towns', '社區人文'], ['videos', '影片精選'], ['media', '媒體報導'], ['events', '近期活動'], ['sep', '網站呈現'],
    ['home', '首頁'], ['aboutGallery','關於與圖集'], ['nav', '選單'], ['visit', '預約與詢問'], ['shanhaiji', '山海集'], ['basic', '基本資料'], ['sep', '共用設定與維護'],
    ['content', '圖示與頁尾'], ['photos', '照片庫'], ['history', '版本紀錄'],
  ];

  function render() {
    clearRichImageSelection();
    $('#tabs').innerHTML = TABS.map(function (t) {
      return t[0] === 'sep' ? '<div class="sep">' + esc(t[1] || '') + '</div>' : '<button type="button" data-tab="' + t[0] + '"' + (tab === t[0] ? ' aria-current="page"' : '') + '>' + t[1] + '</button>';
    }).join('');
    var fn = { dashboard:viewDashboard, fbImport:viewFbImport, services: viewItems, towns: viewItems, media: viewItems, videos: viewVideos, events: viewEvents, home: viewHome, nav: viewNav,
      aboutGallery:viewAboutGallery, visit: viewVisit, shanhaiji: viewShanhaiji, basic: viewBasic, content: viewContent, photos: viewPhotos, history: viewHistory }[tab];
    $('#main').innerHTML = fn();
    $$('[data-rich]',$('#main')).forEach(function(el){el._richInitialHTML=el.innerHTML;el._richInitialValue=getPath(state,el.getAttribute('data-rich'))||'';});
    organizeView();
    if (tab === 'history') loadHistory();
    markDirty();
  }

  function inp(path, label, opts) {
    opts = opts || {};
    var v = getPath(state, path);
    var tag;
    if (opts.textarea) tag = '<textarea data-bind="' + path + '"' + (opts.rows ? ' rows="' + opts.rows + '"' : '') + '>' + esc(v) + '</textarea>';
    else if (opts.lines) tag = '<textarea data-bind-lines="' + path + '" rows="' + (opts.rows || 4) + '">' + esc((v || []).join('\n')) + '</textarea>';
    else if (opts.select) tag = '<select data-bind="' + path + '">' + opts.select.map(function (o) {
      var val = typeof o === 'string' ? o : o[0], lab = typeof o === 'string' ? (o || '（不指定）') : o[1];
      return '<option value="' + esc(val) + '"' + (String(v || '') === String(val) ? ' selected' : '') + '>' + esc(lab) + '</option>';
    }).join('') + '</select>';
    else tag = '<input data-bind="' + path + '" type="' + (opts.type || 'text') + '" value="' + esc(v) + '"' + (opts.list ? ' list="' + opts.list + '"' : '') + (opts.placeholder ? ' placeholder="' + esc(opts.placeholder) + '"' : '') + '>';
    return '<label class="' + (opts.full ? 'field-full' : '') + '">' + esc(label) + (opts.hint ? '<span class="hint">' + esc(opts.hint) + '</span>' : '') + tag + '</label>';
  }
  function chk(path, label) {
    return '<label class="check"><input type="checkbox" data-bind="' + path + '"' + (getPath(state, path) ? ' checked' : '') + '> ' + esc(label) + '</label>';
  }
  function imgField(path, label) {
    var v = getPath(state, path);
    return '<div class="field-full"><label>' + esc(label) + '</label><div class="imgfield">' +
      (v ? '<img src="' + esc(imgSrc(v)) + '" alt="">' : '<div class="noimg">沒有照片</div>') +
      '<button class="btn" type="button" data-act="pickImg" data-path="' + path + '">選擇照片</button>' +
      (v ? '<button class="btn danger" type="button" data-act="clearImg" data-path="' + path + '">移除</button>' : '') + '</div></div>';
  }
  function galleryField(path) {
    var list = getPath(state, path) || [];
    return '<div class="field-full"><label>照片集與圖片說明</label><div class="list">' + list.map(function (photo, i) {
      if (typeof photo === 'string') photo = list[i] = { image: photo, alt: '', caption: '' };
      var p = path + '.' + i;
      return '<div class="panel"><div class="grid2">' + imgField(p + '.image', '照片') + inp(p + '.alt', '替代文字') + inp(p + '.caption', '照片下方說明') +
        '<div><button class="btn small" type="button" data-act="galMove" data-d="-1" data-path="' + path + '" data-i="' + i + '">上移</button> ' +
        '<button class="btn small" type="button" data-act="galMove" data-d="1" data-path="' + path + '" data-i="' + i + '">下移</button> ' +
        '<button class="btn danger small" type="button" data-act="galDel" data-path="' + path + '" data-i="' + i + '">移除</button></div></div></div>';
    }).join('') + '<button class="btn" type="button" data-act="galAdd" data-path="' + path + '">＋ 加入照片</button></div></div>';
  }

  function moveBtns(list, i) {
    return '<button class="btn icon small" type="button" title="上移" data-act="move" data-list="' + list + '" data-i="' + i + '" data-d="-1">↑</button>' +
      '<button class="btn icon small" type="button" title="下移" data-act="move" data-list="' + list + '" data-i="' + i + '" data-d="1">↓</button>';
  }
  function head(title, desc) { return '<h1>' + title + '</h1><p class="muted">' + desc + '</p>'; }

  function siteLink(query) { return new URL(query, USB.siteUrl).href; }
  function filterPhotos(scope) {
    var isMain = scope === 'main', query = (isMain ? photoQuery : pickerQuery).trim().toLowerCase();
    var rows = $$((isMain ? '#main' : '#pickerLib') + ' [data-photo-name]'), count = 0;
    rows.forEach(function(row) { row.hidden = row.dataset.photoName.toLowerCase().indexOf(query) < 0; if (!row.hidden) count++; });
    var status = $(isMain ? '#photoSearchStatus' : '#pickerSearchStatus');
    if (status) status.textContent = '顯示 ' + count + ' / ' + rows.length + ' 張照片' + (query && !count ? '，請換個關鍵字。' : '');
  }
  function organizeView() {
    if(tab==='fbImport'&&fbBusy)$$('input,textarea,button',$('#main')).forEach(function(e){e.disabled=true;});
    // Ordinary content stays visible; infrequent settings remain available on demand.
    function foldFields(title, paths) {
      var nodes = paths.map(function(path) { var e = $('[data-bind="' + path + '"], [data-bind-lines="' + path + '"]', $('#main')); return e && e.closest('label'); }).filter(Boolean);
      if (!nodes.length) return;
      var box = document.createElement('details'), grid = document.createElement('div');
      box.className = 'advanced field-full'; box.innerHTML = '<summary>' + esc(title) + '</summary>';
      grid.className = 'grid2'; nodes[0].parentNode.insertBefore(box, nodes[0]);
      box.appendChild(grid); nodes.forEach(function(n) { grid.appendChild(n); });
    }
    if (tab === 'home') foldFields('光影細節（通常不需修改）', ['site.hero.sunStrength','site.hero.sunDuration','site.hero.rayStrength','site.hero.rayDuration']);
    if (tab === 'basic') foldFields('WordPress 連線設定（移交或更換來源時才需修改）', ['site.wordpressSite','site.wordpressBlogId']);
    if (tab === 'content') {
      foldFields('統計進階設定與顯示文字', ['site.statistics.mode','site.goatcounter','site.statistics.allowedHosts','site.statistics.inactiveHostText','site.statistics.countEveryPageview','site.statistics.label','site.statistics.historicalLabel','site.statistics.unit','site.statistics.breakdown']);
      foldFields('訂閱欄位與按鈕文字', ['site.footer.subscribeHint','site.footer.subscribeButton','site.footer.subscribePlaceholder','site.footer.contactTitle']);
      var fallback = $('[data-path="site.visuals.videoFallback"]');
      if (fallback) {
        var shared = document.createElement('details'); shared.className = 'advanced field-full'; shared.innerHTML = '<summary>影片預設封面（未指定個別封面時使用）</summary>';
        var parent = fallback.closest('.field-full'); parent.parentNode.insertBefore(shared,parent);
        shared.appendChild(parent);
      }
    }
    if (editing && (tab === 'services' || tab === 'towns' || tab === 'media' || tab === 'shanhaiji')) {
      var slug = $('[data-bind$=".slug"]');
      if (slug) foldFields('網址設定（建立後通常不需修改）', [slug.dataset.bind]);
      if (tab === 'services') foldFields('個別預約設定（選填）', ['services.' + editing.i + '.bookingText','services.' + editing.i + '.bookingUrl']);
      $$('#main > .panel').forEach(function(panel) {
        var heading = $('h2',panel);
        if (!heading || heading.textContent !== '相關紀錄') return;
        var details = document.createElement('details'); details.className = 'panel'; details.innerHTML = '<summary>相關文章設定（選填）</summary>';
        panel.replaceWith(details); heading.remove(); while(panel.firstChild) details.appendChild(panel.firstChild);
      });
    }
    $$('#main details').forEach(function(d,i) {
      var key = tab + ':' + (editing ? editing.i : 'list') + ':' + i;
      d.open = !!detailState[key]; d.addEventListener('toggle', function() { detailState[key] = d.open; });
    });
    if (uploadReport.length) $('#main').insertAdjacentHTML('afterbegin', uploadReportHtml());
    if (tab === 'photos') filterPhotos('main');
  }

  // 協會服務、社區人文
  var fbDraft = {url:'',title:'',date:'',summary:'',text:'',cover:'',coverAlt:'',confirmed:false};
  var fbNotice = '', fbBusy = false;
  var CONTENT_NAMES = {site:'網站設定',services:'協會服務',towns:'社區人文',videos:'影片精選',events:'近期活動',media:'媒體報導',shanhaiji:'山海集'};
  var FIELD_NAMES = {title:'標題',summary:'摘要',body:'內文',cover:'封面',coverAlt:'封面說明',hidden:'顯示狀態',slug:'網址代稱',date:'日期',url:'網址',category:'分類',fee:'費用',duration:'時間',capacity:'人數',audience:'對象',bookingUrl:'預約連結',bookingText:'預約按鈕',notes:'預約須知',gallery:'照片集',phone:'電話',email:'Email',address:'地址',open:'開門時間',close:'關門時間',openDays:'開放日',openText:'開放文字',closures:'休館期間',temporaryClosure:'立即休館',line:'LINE',facebookUrl:'Facebook',image:'照片',alt:'替代文字',caption:'照片說明',show:'顯示',reference:'精選內容',href:'相關文章連結'};
  Object.assign(FIELD_NAMES,{searchPlaceholder:'搜尋框範例',searchIntro:'搜尋頁說明',bookingMessage:'預先帶入的詢問內容',bookingIntro:'表單開頭說明',bookingServiceHint:'詢問內容填寫提示',bookingHelp:'聯絡方式補充說明'});
  function featureOptions() {
    var opts=[['','（請選擇內容）']];
    ['media','services','shanhaiji'].forEach(function(k) {state[k].filter(function(x){return !x.hidden;}).forEach(function(x){opts.push([k+':'+(x.slug||x.title),CONTENT_NAMES[k]+'｜'+x.title]);});});
    var current=state.site.featuredStory.reference;
    if(current&&!opts.some(function(o){return o[0]===current;}))opts.push([current,'原選擇已隱藏或移除，請重新選擇']);
    return opts;
  }
  function ensureLifeFilmSection(s) {
    s.sections=s.sections||[];
    if(s.sections.some(function(x){return x.key==='lifeFilm';}))return;
    var at=s.sections.map(function(x){return x.key;}).indexOf('services');
    if(at<0)at=s.sections.map(function(x){return x.key;}).indexOf('about')+1;
    var about=s.aboutPage||{};
    s.sections.splice(at,0,{key:'lifeFilm',show:true,title:about.filmTitle||'老屋裡的生活影像',intro:about.filmText||'活動、相遇與地方日常，從這裡慢慢看見。滑動照片可瀏覽，點照片可放大。'});
  }
  function ensureOpeningIntro(s) {
    (s.sections||[]).forEach(function(section){
      if(section.key!=='about'||section.introMode==='independent')return;
      if(!section.intro)section.intro=s.description||'';
      section.introMode='independent';
    });
  }
  function ensureFeaturedSection(s) {
    s.sections=s.sections||[];
    if(s.sections.some(function(x){return x.key==='featured';}))return;
    var at=s.sections.map(function(x){return x.key;}).indexOf('services');
    if(at>=0)at++;else{at=s.sections.map(function(x){return x.key;}).indexOf('explore');if(at<0)at=0;}
    s.sections.splice(at,0,{key:'featured',show:!!(s.featuredStory&&s.featuredStory.show),title:'老屋與地方近況',intro:''});
  }
  function featuredSettingsHtml() {
    return '<div class="field-full" id="featuredSettings"><p class="muted">照片、日期、標題與摘要沿用所選內容；本區塊可與其他首頁段落一起排序、顯示或隱藏。</p>'+inp('site.featuredStory.reference','精選內容',{select:featureOptions(),full:true})+'<button type="button" class="btn" data-act="openFbImport">從 Facebook 建立精選</button></div>';
  }
  function viewDashboard() {
    var status=VisitHours.status(state.site.visit||{}), upcoming=state.events.filter(function(e){return (e.end||e.date)>=today();}).sort(function(a,b){return (a.date||'').localeCompare(b.date||'');}).slice(0,4);
    var tasks=[['activity','新增活動','填寫日期、地點與報名資訊'],['closure','設定臨時休館','立即休館或指定期間'],['upload','上傳照片','自動壓縮後加入照片庫'],['services','編輯服務','調整介紹、費用與封面'],['featured','更新首頁精選','選一則值得介紹的地方故事'],['about','編輯關於我們','協會介紹、圖集與年份連結']];
    return head('今天要更新什麼？','修改會先留在本次工作階段；發布前會列出修改摘要，確認後才更新網站。')+
      '<div class="dashboard-tasks">'+tasks.map(function(t){return '<button class="panel dashboard-task" type="button" data-act="quickTask" data-task="'+t[0]+'"><strong>'+t[1]+'</strong><span>'+t[2]+'</span></button>';}).join('')+'</div>'+
      '<div class="panel"><h2>目前設定的開放狀態</h2><p><span class="admin-status-dot '+(status.open?'open':'closed')+'"></span><strong>'+(status.open?'開放中':'目前休館')+'</strong>'+esc(status.reason?'：'+status.reason:'')+'</p><p class="muted">依本次載入及尚未發布的時間設定計算；以台灣時間為準。</p></div>'+
      '<div class="panel"><h2>近期活動</h2>'+(upcoming.length?'<ul>'+upcoming.map(function(e){return '<li>'+esc(e.date||'')+'　'+esc(e.title||'未命名活動')+'</li>';}).join('')+'</ul>':'<p class="muted">目前沒有尚未結束的活動。</p>')+'</div>';
  }
  function quickTask(task) {
    editing=null;
    tab={activity:'events',closure:'visit',upload:'photos',services:'services',featured:'home',about:'aboutGallery',facebook:'fbImport'}[task]||'dashboard';
    if(task==='activity')state.events.unshift({title:'',date:today(),end:'',time:'',place:'陳家古厝',note:'',link:'',service:''});
    render();window.scrollTo(0,0);
    if(task==='closure') {var e=$('[data-bind="site.visit.temporaryClosure.active"]');if(e)e.closest('.panel').scrollIntoView({block:'start'});}
    if(task==='featured'){var field=$('#featuredSettings'),parent=field.parentElement;while(parent){if(parent.tagName==='DETAILS')parent.open=true;parent=parent.parentElement;}field.scrollIntoView({block:'center'});}
    if(task==='upload')$('input[data-act="libUpload"]').click();
  }
  function fieldLabel(path) {
    return path.split('.').map(function(k){return FIELD_NAMES[k]||({site:'網站設定',visit:'開放與聯絡',hero:'首頁古厝',featuredStory:'首頁精選',aboutPage:'關於我們',brand:'標誌',visuals:'共用配圖',photoCollections:'照片圖集',sections:'首頁段落',nav:'選單',statistics:'點閱統計',footer:'頁尾',ui:'介面文字',motion:'動畫',milestones:'年份卡片',featurePhotos:'精選照片'}[k])||(/^\d+$/.test(k)?'第 '+(+k+1)+' 項':k);}).join('／');
  }
  function imageReferences() {
    var result={};
    function add(text,path,context) {
      var found=String(text).match(/uploads\/[^"'\s<>]+/g)||[], direct=ContentSettings.imagePath(text);
      if(direct)found.push(direct);
      if(/<img\b/i.test(text)){var template=document.createElement('template');template.innerHTML=text;$$('img',template.content).forEach(function(im){found.push(im.getAttribute('src')||'');});}
      found.forEach(function(raw){var value=ContentSettings.imagePath(raw.replace(/[)]+$/,''));if(!value)return; if(!result[value])result[value]=[];if(!result[value].some(function(r){return r.path===path;}))result[value].push({path:path,label:context+' → '+fieldLabel(path.replace(/^(site|services|towns|media|shanhaiji|videos|events)\.\d*\.?/,''))});});
    }
    function walk(value,path,context) {
      if(typeof value==='string')add(value,path,context);
      else if(value&&typeof value==='object')Object.keys(value).forEach(function(k){walk(value[k],path+'.'+k,context);});
    }
    FILES.forEach(function(k){if(k==='site')walk(state.site,'site','網站設定');else state[k].forEach(function(x,i){walk(x,k+'.'+i,CONTENT_NAMES[k]+'「'+(x.title||x.cardTitle||'未命名')+'」');});});
    return result;
  }
  function photoUsageHtml(path,refs) {
    var list=refs[path]||[];
    return list.length?'<details class="photo-usage"><summary>使用於 '+list.length+' 個位置</summary><ul>'+list.map(function(r){return '<li><button type="button" class="usage-link" data-act="editPhotoUsage" data-path="'+esc(r.path)+'">'+esc(r.label)+'</button></li>';}).join('')+'</ul></details>':'<span class="muted">未在目前資料中找到引用</span>';
  }
  function editPhotoUsage(path) {
    var parts=path.split('.'), group=parts[0];editing=null;
    if(group!=='site'){tab=group;if(['services','towns','media','shanhaiji'].indexOf(group)>=0)editing={list:group,i:+parts[1]};}
    else tab={hero:'home',exploreCards:'home',sections:'home',featuredStory:'home',motion:'home',aboutPage:'aboutGallery',photoCollections:'aboutGallery',visit:'visit',nav:'nav',brand:'content',visuals:'content',statistics:'content',footer:'content',goatcounter:'content',shanhaiji:'shanhaiji'}[parts[1]]||'basic';
    render();var target=$$('[data-bind],[data-bind-lines],[data-rich],[data-act="pickImg"]',$('#main')).filter(function(e){return [e.getAttribute('data-bind'),e.getAttribute('data-bind-lines'),e.getAttribute('data-rich'),e.getAttribute('data-path')].indexOf(path)>=0;})[0];
    if(target){var parent=target.parentElement;while(parent&&parent!==$('#main')){if(parent.tagName==='DETAILS')parent.open=true;parent=parent.parentElement;}var box=target.closest('.panel')||target;box.classList.add('usage-highlight');box.scrollIntoView({block:'center'});if(target.focus)target.focus({preventScroll:true});}
    else {window.scrollTo(0,0);toast('已前往所屬設定；此引用可能位於隱藏的版面設定或相容欄位。',6000);}
  }
  function changeRows() {
    var rows=[];
    function walk(before,after,path) {
      if(JSON.stringify(before)===JSON.stringify(after))return;
      if(Array.isArray(before)&&Array.isArray(after)){for(var i=0;i<Math.max(before.length,after.length);i++)walk(before[i],after[i],path+'.'+i);return;}
      if(before&&after&&!Array.isArray(before)&&!Array.isArray(after)&&typeof before==='object'&&typeof after==='object'){
        Array.from(new Set(Object.keys(before).concat(Object.keys(after)))).forEach(function(k){walk(before[k],after[k],path+'.'+k);});return;
      }
      rows.push({path:path,before:before,after:after});
    }
    walk(saved.site,state.site,'site');
    ['services','towns','videos','events','media','shanhaiji'].forEach(function(k){
      var before=saved[k]||[],after=state[k]||[],key=function(x,i){return x.slug||x.title||'#'+i;},old={},now={};
      before.forEach(function(x,i){old[key(x,i)]=x;});after.forEach(function(x,i){now[key(x,i)]=x;});
      Object.keys(now).forEach(function(id){if(!old[id])rows.push({kind:'新增',label:CONTENT_NAMES[k]+'「'+(now[id].title||id)+'」'});else if(JSON.stringify(old[id])!==JSON.stringify(now[id])){
        var fields=Array.from(new Set(Object.keys(old[id]).concat(Object.keys(now[id])))).filter(function(f){return JSON.stringify(old[id][f])!==JSON.stringify(now[id][f]);});
        fields.forEach(function(f){rows.push({path:k+'.'+f,label:CONTENT_NAMES[k]+'「'+(now[id].title||id)+'」／'+(FIELD_NAMES[f]||f),before:old[id][f],after:now[id][f]});});
      }});
      Object.keys(old).forEach(function(id){if(!now[id])rows.push({kind:'刪除',label:CONTENT_NAMES[k]+'「'+(old[id].title||id)+'」'});});
      if(before.length===after.length&&Object.keys(old).every(function(id){return now[id];})&&before.map(key).join('|')!==after.map(key).join('|'))rows.push({kind:'排序',label:CONTENT_NAMES[k]+'顯示順序'});
    });
    return rows;
  }
  function shortValue(value) {
    if(value==null||value==='')return '（空白）';
    if(typeof value==='boolean')return value?'是':'否';
    if(typeof value==='object'&&value.reference!=null){var selected=featureOptions().filter(function(x){return x[0]===value.reference;})[0];return (selected?selected[1]:value.reference||'未選內容')+(value.show?'（顯示）':'（隱藏）');}
    return Array.isArray(value)?'共 '+value.length+' 項':typeof value==='object'?'設定內容':String(value);
  }
  function publishReviewHtml() {
    var rows=changeRows(),newPhotos=Object.keys(pending),deleted=Object.keys(removed),bytes=newPhotos.reduce(function(n,p){return n+Math.floor(pending[p].b64.length*3/4);},0);
    return '<p>請確認這次要更新的內容。按「確認發布」後才會寫入 GitHub。</p><ul class="change-summary">'+rows.map(function(r){
      var label=r.label||fieldLabel(r.path),body='';
      if(!r.kind){var before=shortValue(r.before),after=shortValue(r.after);var long=r.path.endsWith('.body')||before.length>120||after.length>120;body=long?'：內容已修改':'：<del>'+esc(before)+'</del> → <ins>'+esc(after)+'</ins>';if(/\.(cover|image)$/.test(r.path)&&typeof r.after==='string'&&ContentSettings.imagePath(r.after))body+='<img class="summary-thumb" src="'+esc(imgSrc(r.after))+'" alt="更新後的圖片">';}
      return '<li>'+(r.kind?'<strong>'+esc(r.kind)+'</strong>　':'')+esc(label)+body+'</li>';
    }).join('')+'</ul>'+(newPhotos.length?'<p>新增照片：'+newPhotos.length+' 張，共 '+fileSize(bytes)+'</p>':'')+(deleted.length?'<p class="notice bad">刪除照片：'+deleted.length+' 張（發布後將從目前版本移除）</p>':'')+
      '<div class="row-acts"><button class="btn" type="button" data-close>返回編輯</button><button class="btn primary" type="button" data-act="confirmPublish">確認發布</button></div>';
  }
  function requestPublish() {
    if(publishing||uploading||fbBusy||!isDirty())return;
    syncRich();var errors=validate();
    if(errors.length){showDialog('還不能發布','<ul>'+errors.map(function(e){return '<li>'+esc(e)+'</li>';}).join('')+'</ul>');return;}
    showDialog('發布前修改摘要',publishReviewHtml());
  }
  function viewFbImport() {
    function field(key,label,rows){return '<label class="field-full">'+label+(rows?'<textarea rows="'+rows+'" data-fb="'+key+'">'+esc(fbDraft[key])+'</textarea>':'<input data-fb="'+key+'" type="'+(key==='date'?'date':'text')+'" value="'+esc(fbDraft[key])+'">')+'</label>';}
    return head('從 Facebook 建立首頁精選','先讀取貼文，再核對內容。Facebook 若要求登入，可直接貼上文字、選擇照片完成。這裡不會要求或儲存 Facebook 密碼。')+
      '<div class="panel"><h2>1. 貼文來源</h2>'+field('url','Facebook 貼文網址')+'<div class="row-acts"><button class="btn" type="button" data-act="readFacebook"'+(fbBusy?' disabled':'')+'>'+(fbBusy?'讀取中…':'讀取貼文')+'</button>'+(safeFacebookUrl(fbDraft.url)?'<a class="btn" href="'+esc(fbDraft.url)+'" target="_blank" rel="noopener">開啟原貼文</a>':'')+'</div>'+(fbNotice?'<p class="notice">'+esc(fbNotice)+'</p>':'')+'</div>'+
      '<div class="panel"><h2>2. 確認官網內容</h2><div class="grid2">'+field('title','標題')+field('date','官網日期（請核對原貼文日期）')+field('summary','首頁短摘要',3)+field('text','完整貼文文字（讀取失敗時可直接貼上）',10)+
      '<div class="field-full"><label>封面照片</label><div class="imgfield">'+(fbDraft.cover?'<img src="'+esc(imgSrc(fbDraft.cover))+'" alt="">':'<div class="noimg">尚未選照片</div>')+'<button class="btn" type="button" data-act="fbCover">從照片庫選擇或上傳</button>'+(fbDraft.remoteCover?'<button class="btn" type="button" data-act="fbDownloadCover"'+(fbBusy?' disabled':'')+'>下載貼文封面並壓縮</button>':'')+'</div></div>'+field('coverAlt','圖片說明')+'</div><p class="muted">一般照片處理後上限 300 KB；影片保留原文連結，請勿把影片網址填入照片欄位。原貼文日期不明時，請自行核對或使用本次整理日期。</p>'+uploadReportHtml()+'</div>'+
      '<div class="panel"><h2>3. 建立草稿</h2><label class="check"><input type="checkbox" data-fb="confirmed"'+(fbDraft.confirmed?' checked':'')+'> 我已核對貼文文字、日期及封面</label><p class="muted">建立後會新增一篇「媒體報導」，並設為首頁精選；仍需經過「發布前修改摘要」才能更新網站。</p><button class="btn primary" type="button" data-act="createFbStory"'+(fbBusy?' disabled':'')+'>建立草稿並設為首頁精選</button></div>';
  }
  function safeFacebookUrl(value) {
    try{var u=new URL(value);return u.protocol==='https:'&&['facebook.com','www.facebook.com','m.facebook.com'].indexOf(u.hostname)>=0&&!u.username&&!u.password&&(!u.port||u.port==='443')&&u.pathname!=='/';}catch(e){return false;}
  }
  function localFacebook(path,body) {
    return fetch('/local/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-USB-Session':USB.session},body:JSON.stringify(body)}).then(function(r){if(!r.ok)throw new Error('讀取未完成，請改用貼上文字及上傳照片。');return r;});
  }
  function readFacebook() {
    if(fbBusy)return;
    if(!safeFacebookUrl(fbDraft.url)){toast('請填入 https://www.facebook.com/ 開頭的貼文網址。');return;}
    if(fbDraft.text&&!confirm('重新讀取會取代目前匯入表單的文字，確定嗎？'))return;
    fbBusy=true;fbNotice='';render();
    localFacebook('facebook-post',{url:fbDraft.url}).then(function(r){return r.json();}).then(function(result){
      if(result.text){fbDraft.text=result.text;fbDraft.title=result.title||result.text.replace(/#[^\s]+/g,'').trim().split('\n')[0].slice(0,36);fbDraft.summary=result.text.replace(/#[^\s]+/g,'').trim().replace(/\s+/g,' ').slice(0,100);fbDraft.date=result.date||today();fbDraft.remoteCover=result.cover||'';fbDraft.confirmed=false;}
      fbNotice=result.message||'已讀取，請核對完整性與日期後再建立草稿。';
    }).catch(function(e){fbNotice=e.message;}).then(function(){fbBusy=false;render();});
  }
  function downloadFacebookCover() {
    if(fbBusy||!fbDraft.remoteCover)return;
    fbBusy=true;render();
    localFacebook('facebook-image',{url:fbDraft.remoteCover}).then(function(r){return r.blob();}).then(function(b){return addUploads([new File([b],'facebook-cover',{type:b.type})]);}).then(function(paths){fbDraft.cover=paths[0];fbNotice='封面已處理，請核對後建立草稿。';}).catch(function(e){fbNotice=e.message;}).then(function(){fbBusy=false;render();});
  }
  function createFbStory() {
    if(fbBusy||uploading)return;
    if(!safeFacebookUrl(fbDraft.url)||!fbDraft.title.trim()||!fbDraft.text.trim()||!/^\d{4}-\d{2}-\d{2}$/.test(fbDraft.date)||!isFinite(Date.parse(fbDraft.date))){toast('請填寫有效的貼文網址、標題、日期及完整文字。');return;}
    if(!fbDraft.confirmed){toast('請先勾選已核對內容。');return;}
    if(state.media.some(function(x){return x.sourceFacebook===fbDraft.url||x.url===fbDraft.url||(x.body||'').indexOf(fbDraft.url)>=0;})){toast('這則貼文已經匯入，請到媒體報導編輯既有內容。');return;}
    var slug='fb-'+fbDraft.date.replace(/-/g,'')+'-'+Math.random().toString(36).slice(2,8);
    var body=fbDraft.text.trim().split(/\n\s*\n/).map(function(p){return '<p>'+esc(p).replace(/\n/g,'<br>')+'</p>';}).join('\n')+'<p><a href="'+esc(fbDraft.url)+'" target="_blank" rel="noopener">閱讀 Facebook 原貼文</a></p>';
    state.media.unshift({slug:slug,title:fbDraft.title.trim(),date:fbDraft.date,outlet:'蕃社30｜Facebook貼文',summary:fbDraft.summary.trim(),body:body,cover:fbDraft.cover,coverAlt:fbDraft.coverAlt||fbDraft.title.trim(),url:fbDraft.url,sourceFacebook:fbDraft.url,hidden:false});
    ensureFeaturedSection(state.site);state.site.sections.filter(function(x){return x.key==='featured';})[0].show=true;
    state.site.featuredStory={show:true,reference:'media:'+slug};fbDraft={url:'',title:'',date:'',summary:'',text:'',cover:'',coverAlt:'',confirmed:false};fbNotice='';
    tab='media';editing={list:'media',i:0};render();window.scrollTo(0,0);toast('草稿已建立並設為首頁精選；確認內容後再發布。',6000);
  }

  function viewItems() {
    var key = tab, isSvc = key === 'services', isMedia = key === 'media';
    var name = { services: '服務', towns: '社區', media: '報導' }[key];
    if (editing && editing.list === key && state[key][editing.i]) return viewItemForm(key, editing.i);
    editing = null;
    var list = state[key];
    return head({ services: '協會服務', towns: '社區人文', media: '媒體報導' }[key], {
        services: '網站的主軸。每一項服務都有自己的介紹頁，首頁與選單會依這裡的順序顯示。拖曳或按箭頭調整順序。',
        towns: '小鎮社區人文的各社區介紹頁。',
        media: '媒體對協會的報導。網站上依日期由新到舊排列，首頁顯示最新幾則（在「首頁」設定）。' }[key]) +
      '<div class="row-acts" style="margin:0 0 16px"><button class="btn primary" type="button" data-act="addItem">＋ 新增' + name + '</button>' +
      '</div>' +
      (list.length ? '<div class="list">' + list.map(function (x, i) { return [x, i]; }).sort(function (a, b) {
        // 媒體報導依日期由新到舊顯示；其他依設定的順序
        return isMedia ? ((b[0].date || '') > (a[0].date || '') ? 1 : -1) : a[1] - b[1];
      }).map(function (row) {
        var x = row[0], i = row[1];
        var src = imgSrc(x.cover, 200);
        return (isMedia ? '<div class="item">' + '<span></span>' : '<div class="item" data-list="' + key + '" data-i="' + i + '"><span class="grip" draggable="true" title="拖曳調整順序">⋮⋮</span>') +
          '<div class="item-main">' + (src ? '<img class="thumb" src="' + esc(src) + '" alt="">' : '<span class="thumb"></span>') +
          '<div class="item-body"><div class="title">' + esc(x.title || '（未命名）') + (x.hidden ? '<span class="badge off">隱藏中</span>' : '') + '</div>' +
          '<div class="sub">' + (isMedia ? esc([x.date, x.outlet].filter(Boolean).join('　')) : esc(x.summary || '')) + '</div></div></div>' +
          '<div class="acts">' + (isMedia ? '' : moveBtns(key, i)) + '<button class="btn small" type="button" data-act="edit" data-i="' + i + '">編輯</button></div></div>';
      }).join('') + '</div>' : '<p class="empty">還沒有' + name + '，按「新增」建立內容。</p>');
  }

  function viewItemForm(key, i) {
    loadWpLists();
    var isSvc = key === 'services', isMedia = key === 'media', p = key + '.' + i, x = state[key][i];
    var param = { services: 'service', towns: 'town', media: 'media' }[key];
    var tagOpts = (wp.tags || []).map(function (t) { return '<option value="' + esc(t.slug) + '">' + esc(t.name) + '</option>'; }).join('');
    var live = saved[key] && saved[key].some(function (s) { return (s.slug || s.title) === (x.slug || x.title); });
    return '<div class="row-acts" style="margin:0 0 12px"><button class="btn" type="button" data-act="back">← 回到清單</button>' +
      (live ? '<a class="btn" target="_blank" rel="noopener" href="' + esc(siteLink('?' + param + '=' + encodeURIComponent(x.slug || x.title))) + '">在網站上看</a>' : '') + '</div>' +
      '<h1>' + esc(x.title || '新的項目') + '</h1><p class="muted">修改會先暫存在這個畫面，按右上角「發布」才會更新網站。</p>' +
      '<div class="panel"><h2>基本</h2><div class="grid2">' +
      inp(p + '.title', isMedia ? '報導標題' : '名稱') +
      inp(p + '.slug', '網址代稱', { hint: '出現在網址裡。建立後盡量不要改，改了舊連結會失效。留空會用名稱。' }) +
      (isMedia ? inp(p + '.outlet', '媒體名稱', { placeholder: '例如：聯合報、客家電視台' }) + inp(p + '.date', '報導日期', { type: 'date' }) +
        inp(p + '.url', '原始報導網址（選填）', { full: true, hint: '有填的話，頁面上會出現「閱讀原始報導」按鈕。', placeholder: 'https://' }) : '') +
      inp(p + '.summary', isMedia ? '摘要' : '一句話介紹', { full: true, hint: isMedia ? '顯示在列表上，約 30 到 60 字。' : '顯示在首頁卡片與頁面標題下方，約 20 到 40 字。' }) +
      inp(p + '.coverAlt', '封面圖片說明（替代文字）') + imgField(p + '.cover', '封面照片') + '</div>' +
      '<div class="row-acts">' + chk(p + '.hidden', '暫時隱藏（不在網站上顯示）') + '</div></div>' +
      (isMedia ? '' : isSvc ? '<div class="panel"><h2>服務資訊</h2><p class="muted">顯示在服務頁右側，沒有的可以留空。</p><div class="grid2">' +
        inp(p + '.category','卡片分類標籤',{placeholder:'例如：走讀導覽、工藝手作'}) + inp(p + '.bookingText','卡片預約按鈕文字',{placeholder:'預約與詢問'}) +
        inp(p + '.audience', '適合對象', { placeholder: '例如：國小以上、團體 10 人起' }) +
        inp(p + '.duration', '所需時間', { placeholder: '例如：約 90 分鐘' }) +
        inp(p + '.capacity', '人數', { placeholder: '例如：10–40 人' }) +
        inp(p + '.fee', '費用', { placeholder: '例如：每人 200 元' }) +
        inp(p + '.bookingUrl', '預約表單網址', { full: true, hint: '留空使用「預約與詢問」的表單。網址中可放 {service}，會自動換成服務名稱；一般網址不會任意附加參數。' }) +
        inp(p + '.notes', '預約須知（一行一項，選填）', { textarea: true, full: true, rows: 4, hint: '例如：請於一週前預約；10 人以上可包場；雨天照常進行。' }) + '</div></div>'
        : '<div class="panel"><h2>地點</h2>' + inp(p + '.mapUrl', 'Google 地圖連結', { hint: '在 Google 地圖找到地點 → 分享 → 複製連結' }) + '</div>') +
      '<div class="panel"><h2>內文</h2>' + richHtml(p + '.body') + '</div>' +
      (isMedia ? '' : '<div class="panel"><h2>照片集</h2>' + galleryField(p + '.gallery') + '</div>') +
      (isMedia ? '' : '<div class="panel"><h2>相關紀錄</h2><p class="muted">從 WordPress 自動列出相關文章。選分類或標籤其中一個即可，都不選就不顯示。</p><div class="grid2">' +
      inp(p + '.relatedCategory', 'WordPress 分類', { select: [''].concat(wp.cats || []).concat(x.relatedCategory && (wp.cats || []).indexOf(x.relatedCategory) < 0 ? [x.relatedCategory] : []) }) +
      inp(p + '.relatedTag', 'WordPress 標籤', { list: 'wpTags', hint: '輸入標籤，會出現建議', placeholder: '例如：導覽' }) +
      '<datalist id="wpTags">' + tagOpts + '</datalist></div></div>') +
      '<div class="row-acts"><button class="btn" type="button" data-act="back">← 回到清單</button><span class="spacer"></span>' +
      '<button class="btn danger" type="button" data-act="delItem" data-i="' + i + '">刪除這個' + { services: '服務', towns: '社區', media: '報導' }[key] + '</button></div>';
  }

  function viewVideos() {
    return head('影片精選', '影片網址與封面分別管理；封面上傳至照片庫，播放時才連到 YouTube。') +
      '<div class="row-acts" style="margin:0 0 16px"><button class="btn primary" type="button" data-act="addVideo">＋ 新增影片</button>' +
      '</div>' +
      (state.videos.length ? '<div class="list">' + state.videos.map(function (v, i) {
        var id = (String(v.url || '').match(/(?:youtu\.be\/|v=|embed\/|shorts\/|live\/)([\w-]{11})/) || [])[1];
        return '<div class="item" data-list="videos" data-i="' + i + '"><span class="grip" draggable="true" title="拖曳調整順序">⋮⋮</span>' +
          '<div class="item-main">' + '<img class="thumb" src="' + esc(imgSrc(v.cover || state.site.visuals.videoFallback)) + '" alt="' + esc(v.coverAlt || v.title) + '">' +
          '<div class="item-body"><div class="title">' + esc(v.title || '（未命名）') + (v.hidden ? '<span class="badge off">隱藏中</span>' : '') + (id ? '' : '<span class="badge warn">網址待填</span>') + '</div></div></div>' +
          '<div class="acts">' + moveBtns('videos', i) + '<button class="btn danger small" type="button" data-act="delRow" data-list="videos" data-i="' + i + '">刪除</button></div>' +
          '<div class="item-form grid2">' + inp('videos.' + i + '.title', '標題') + inp('videos.' + i + '.url', 'YouTube 網址') +
          imgField('videos.' + i + '.cover', '影片封面（存於照片庫）') + inp('videos.' + i + '.coverAlt', '封面圖片說明') + inp('videos.' + i + '.description', '說明（選填）', { full: true }) + chk('videos.' + i + '.hidden', '暫時隱藏') + '</div></div>';
      }).join('') + '</div>' : '<p class="empty">還沒有影片。</p>');
  }

  function viewEvents() {
    var t = today();
    var svc = [['', '（不指定）']].concat(state.services.map(function (s) { return [s.slug || s.title, s.title]; }));
    var past = state.events.filter(function (e) { return (e.end || e.date) < t; }).length;
    return head('近期活動', '活動結束後會自動從網站上消失。指定服務的話，活動也會出現在那個服務的頁面。') +
      '<div class="row-acts" style="margin:0 0 16px"><button class="btn primary" type="button" data-act="addEvent">＋ 新增活動</button>' +
      '<button class="btn" type="button" data-act="sortEvents">依日期排序</button>' +
      (past ? '<button class="btn danger" type="button" data-act="clearPast">刪除已結束的活動（' + past + '）</button>' : '') + '</div>' +
      (state.events.length ? '<div class="list">' + state.events.map(function (e, i) {
        var p = 'events.' + i;
        var over = e.date && (e.end || e.date) < t;
        return '<div class="item"><span></span><div class="item-body"><div class="title">' + esc(e.title || '（未命名）') + (over ? '<span class="badge">已結束</span>' : '') + '</div></div>' +
          '<div class="acts"><button class="btn danger small" type="button" data-act="delRow" data-list="events" data-i="' + i + '">刪除</button></div>' +
          '<div class="item-form grid3">' + inp(p + '.title', '活動名稱') + inp(p + '.date', '開始日期', { type: 'date' }) + inp(p + '.end', '結束日期（選填）', { type: 'date' }) +
          inp(p + '.time', '時間', { placeholder: '10:00–16:00' }) + inp(p + '.place', '地點') + inp(p + '.service', '屬於哪個服務', { select: svc }) +
          inp(p + '.note', '說明', { placeholder: '例如：免費入場' }) + inp(p + '.link', '報名或詳情連結（選填）', { placeholder: 'https://' }) + '</div></div>';
      }).join('') + '</div>' : '<p class="empty">目前沒有活動。</p>');
  }

  var SECTION_NAMES = { lifeFilm:'老屋裡的生活影像', featured:'老屋與地方近況（首頁精選）', about: '首頁開場短文', services: '協會的服務', booking: '預約與詢問', explore: '探索更多（社區、報導、影片、山海集、文章的入口）', events: '近期活動', towns: '小鎮社區人文', shanhaiji: '山海集', videos: '影片精選', posts: '最新文章（WordPress）', media: '媒體報導', visit: '到訪資訊' };
  function viewHome() {
    return head('首頁', '依序設定封面、區塊順序與探索入口；首頁精選在區塊清單內設定。各區塊的標題與說明可展開編輯，服務內容仍在「協會服務」維護。') +
      '<div class="panel"><h2>1. 首頁封面</h2><div class="grid2">' +
      imgField('site.hero.illustration', '古厝場域圖（首頁右側）') + inp('site.hero.illustrationAlt', '古厝圖的替代文字') +
      '<p class="muted field-full">門額、左右門柱文字及年份已包含在古厝圖片中；若要修改這些文字，請更換圖片。</p>' +
      chk('site.hero.lightEffects','啟用古厝自然斜陽與柔和光束') +
      inp('site.hero.sunStrength','自然斜陽強度（%）',{type:'number',hint:'預設170；0表示不顯示斜陽，最高300。'}) +
      inp('site.hero.sunDuration','自然斜陽每輪秒數',{type:'number',hint:'預設11秒，與光束各自循環。'}) +
      inp('site.hero.rayStrength','耶穌光強度（%）',{type:'number',hint:'預設80；0表示不顯示光束，最高200。'}) +
      inp('site.hero.rayDuration','耶穌光每輪秒數',{type:'number',hint:'預設7秒，光束已加寬與柔化。'}) +
      inp('site.hero.entryText', '古厝故事入口文字') + inp('site.hero.entryHref', '古厝故事連結', {hint:'通常填 ?view=about；站內頁請使用相對連結。'}) +
      inp('site.hero.note', '古厝圖下方說明', {full:true}) + '</div></div>' +
      '<div class="panel"><h2>2. 區塊顯示與排序</h2><p class="muted">由上往下是首頁內容順序，可拖曳或用箭頭移動。首頁精選也在清單內，可自由調整位置、顯示或隱藏。</p><div class="list">' + state.site.sections.map(function (s, i) {
        var p = 'site.sections.' + i;
        return '<div class="item" data-list="site.sections" data-i="' + i + '"><span class="grip" draggable="true" title="拖曳調整順序">⋮⋮</span>' +
          '<div class="item-body"><div class="title">' + esc(SECTION_NAMES[s.key] || s.key) + (s.show ? '' : '<span class="badge off">不顯示</span>') + '</div></div>' +
          '<div class="acts">' + moveBtns('site.sections', i) + '</div>' +
          '<div class="item-form">' + chk(p + '.show', '在首頁顯示') +
          (s.key === 'about' ? inp(p + '.intro','首頁開場短文',{textarea:true,rows:4,full:true,hint:'此欄就是首頁顯示的文字，不會取用網站簡介。留空不顯示短文；也可取消上方勾選來隱藏。'}) :
          '<details class="home-section-fields"><summary>'+(s.key==='featured'?'選擇精選內容與編輯標題':'編輯標題與說明')+'</summary><div class="grid2">' + inp(p + '.title', '段落標題') +
          inp(p + '.intro', '段落說明（選填）') +
          (s.key === 'media' ? inp(p + '.count', '首頁顯示幾則', { type: 'number' }) : '') + (s.key === 'posts' ? inp('site.homePostCount','首頁顯示幾篇',{type:'number'}) : '') + (s.key === 'services' ? chk('site.motion.serviceReveal','服務項目進入畫面時依序浮現一次') : '') + (s.key === 'lifeFilm' ? '<p class="muted field-full">圖集與影像帶速度由「關於與圖集」共用管理；這裡控制首頁的位置、顯示及標題說明。</p>' : '') + (s.key === 'featured' ? featuredSettingsHtml() : '') + '</div></details>')+'</div></div>';
      }).join('') + '</div></div>' +
      '<div class="panel"><h2>3. 探索更多入口</h2><p class="muted">各入口的圖片、圖示、標題、說明、連結及順序都可設定。圖示可留空。</p>' +
      state.site.exploreCards.map(function(x,i){var p='site.exploreCards.'+i;return '<details class="panel home-explore-card"><summary>'+esc(x.title||'未命名入口')+'</summary><div class="acts">'+moveBtns('site.exploreCards',i)+
      '<button class="btn danger small" type="button" data-act="delRow" data-list="site.exploreCards" data-i="'+i+'">刪除</button></div><div class="grid2">'+
      inp(p+'.title','入口標題')+inp(p+'.description','入口說明',{hint:'可使用 {towns}、{media}、{videos} 自動帶入數量。'})+inp(p+'.href','連結')+
      imgField(p+'.cover','入口配圖')+inp(p+'.coverAlt','配圖替代文字')+imgField(p+'.icon','自訂圖示（選填）')+chk(p+'.newTab','新分頁開啟')+chk(p+'.hidden','暫時隱藏')+'</div></details>';}).join('')+
      '<button class="btn" type="button" data-act="addExplore">＋ 新增入口</button></div>';
  }

  var NAV_TYPES = [['auto-services', '服務項目（自動列出所有服務）'], ['auto-towns', '社區人文（自動列出所有社區）'], ['service', '某一項服務'], ['town', '某一個社區'],
    ['videos', '影片精選'], ['media', '媒體報導'], ['posts', '所有文章'], ['visit', '預約與詢問'], ['search', '搜尋'], ['category', 'WordPress 分類'], ['url', '其他網址'], ['menu', '自訂下拉選單']];
  function navTarget(p, it) {
    if (it.type === 'service') return inp(p + '.target', '哪一項服務', { select: state.services.map(function (s) { return [s.slug || s.title, s.title]; }) });
    if (it.type === 'town') return inp(p + '.target', '哪一個社區', { select: state.towns.map(function (s) { return [s.slug || s.title, s.title]; }) });
    if (it.type === 'category') return inp(p + '.target', '分類名稱', { placeholder: '例如：媒體報導' });
    if (it.type === 'url') return inp(p + '.target', '網址', { placeholder: 'https://' });
    return '<span></span>';
  }
  function viewNav() {
    return head('選單', '網站最上方的選單。「服務項目」「社區人文」會自動列出所有項目，新增服務時不用再改選單。') +
      '<div class="row-acts" style="margin:0 0 16px"><button class="btn primary" type="button" data-act="addNav">＋ 新增選單項目</button></div>' +
      '<div class="list">' + state.site.nav.map(function (it, i) {
        var p = 'site.nav.' + i;
        return '<div class="item" data-list="site.nav" data-i="' + i + '"><span class="grip" draggable="true" title="拖曳調整順序">⋮⋮</span>' +
          '<div class="item-body"><div class="title">' + esc(it.label || '（未命名）') + '</div></div>' +
          '<div class="acts">' + moveBtns('site.nav', i) + '<button class="btn danger small" type="button" data-act="delRow" data-list="site.nav" data-i="' + i + '">刪除</button></div>' +
          '<div class="item-form grid3">' + inp(p + '.label', '顯示文字') + inp(p + '.type', '連到', { select: NAV_TYPES, rerender: true }) + navTarget(p, it) + '</div>' +
          (it.type === 'menu' ? '<div class="item-form"><p class="muted">下拉選單的項目：</p>' + (it.children || []).map(function (c, j) {
            var cp = p + '.children.' + j;
            return '<div class="grid3" style="margin-bottom:10px">' + inp(cp + '.label', '顯示文字') +
              inp(cp + '.type', '連到', { select: NAV_TYPES.filter(function (t) { return !/^(auto-|menu)/.test(t[0]); }) }) + navTarget(cp, c) +
              '<div class="field-full row-acts" style="margin-top:0">' + moveBtns(p + '.children', j) + '<button class="btn danger small" type="button" data-act="delRow" data-list="' + p + '.children" data-i="' + j + '">刪除</button></div></div>';
          }).join('') + '<button class="btn small" type="button" data-act="addNavChild" data-path="' + p + '.children">＋ 新增下拉項目</button></div>' : '') + '</div>';
      }).join('') + '</div>';
  }

  function closureSettings() {
    var rows = state.site.visit.closures || [];
    return '<div class="panel"><h2>臨時休館與指定期間</h2><p class="muted">全部採台灣時間，優先於每週固定開放時間。設定後按右上角「發布」才會在網站生效。</p>' +
      chk('site.visit.temporaryClosure.active', '立即休館，直到手動解除（優先於所有日期設定）') +
      inp('site.visit.temporaryClosure.reason', '立即休館原因（選填）', {placeholder:'例如：颱風影響，暫停開放'}) +
      '<h3>指定期間休館</h3><p class="muted">可設定單日、多日或部分時段。整天休館請設當天 00:00 至隔天 00:00；到達結束時間即恢復原本時段。保留已到期紀錄不會影響開放。</p>' +
      rows.map(function (x, i) {
        var p = 'site.visit.closures.' + i;
        return '<div class="panel"><div class="grid2">' +
          inp(p + '.start', '休館開始（台灣時間）', {type:'datetime-local'}) +
          inp(p + '.end', '休館結束（台灣時間）', {type:'datetime-local'}) +
          inp(p + '.reason', '休館原因（選填）', {full:true,placeholder:'例如：場地維修'}) +
          '</div><button class="btn danger small" type="button" data-act="delRow" data-list="site.visit.closures" data-i="' + i + '">刪除此休館設定</button></div>';
      }).join('') + '<button class="btn" type="button" data-act="addClosure">＋ 新增休館期間</button></div>';
  }

  function viewVisit() {
    var days = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
    var on = state.site.visit.openDays || [];
    return head('預約與詢問', '顯示在首頁「預約與詢問」「到訪陳家古厝」、服務頁與頁尾。') +
      '<div class="panel"><h2>開放時間</h2><label>開放日</label><div class="days" style="margin:6px 0 14px">' + days.map(function (d, i) {
        return '<label><input type="checkbox" data-day="' + i + '"' + (on.indexOf(i) >= 0 ? ' checked' : '') + '> ' + d + '</label>';
      }).join('') + '</div><div class="grid3">' + inp('site.visit.openText', '開放日文字', { placeholder: '週三至週日' }) +
      inp('site.visit.open', '開門時間', { type: 'time' }) + inp('site.visit.close', '關門時間', { type: 'time' }) + '</div>' +
      '<p class="muted">網站會依台北時間自動顯示「現在開放中」或「目前休館」。</p></div>' +
      closureSettings() +
      '<div class="panel"><h2>地址與交通</h2><div class="grid2">' + inp('site.visit.address', '地址', { full: true }) +
      inp('site.visit.transport', '交通方式（選填）', { textarea: true, full: true, rows: 3 }) + '</div></div>' +
      '<div class="panel"><h2>聯絡與預約</h2><div class="grid2">' + inp('site.visit.phone', '電話') + inp('site.visit.email', 'Email', { type: 'email' }) +
      inp('site.visit.facebookLabel', 'Facebook 名稱') + inp('site.visit.facebookUrl', 'Facebook 網址') +
      inp('site.visit.line', 'LINE ID 或連結（選填）') + inp('site.visit.bookingUrl', '預約表單網址（選填）', { hint: '例如 Google 表單。留空不顯示外部表單按鈕，仍可使用 LINE、Email 或電話詢問。' }) + '</div></div>' +
      '<details class="panel"><summary><strong>詢問表單文字（選填）</strong></summary><p class="muted">只有需要修改表單說明時才需展開；服務種類請到「協會服務」維護。</p><div class="grid2">' +
      inp('site.ui.bookingIntro','表單開頭說明',{textarea:true,rows:2,full:true}) +
      inp('site.ui.bookingMessage','預先帶入的詢問內容',{textarea:true,rows:3,full:true,hint:'{service} 會自動換成所選服務名稱，建議保留。'}) +
      inp('site.ui.bookingServiceHint','詢問內容填寫提示',{textarea:true,rows:2,full:true}) +
      inp('site.ui.bookingHelp','聯絡方式補充說明',{textarea:true,rows:2,full:true}) + '</div></details>';
  }

  function viewShanhaiji() {
    var list = state.shanhaiji;
    if (editing && editing.list === 'shanhaiji' && list[editing.i]) {
      var i = editing.i, x = list[i], p = 'shanhaiji.' + i;
      var live = (saved.shanhaiji || []).some(function (s) { return s.slug === x.slug; });
      return head(x.cardTitle || x.title || '新增一期山海集', '封面、期別與完整內文都在這裡編輯，發布後更新網站。') +
        '<div class="row-acts"><button class="btn" type="button" data-act="back">← 回到山海集</button>' +
        (live ? '<a class="btn" href="' + esc(siteLink('?issue=' + encodeURIComponent(x.slug))) + '" target="_blank" rel="noopener">在網站上看</a>' : '') + '</div>' +
        '<div class="panel"><h2>期別與封面</h2><div class="grid2">' +
        inp(p + '.cardTitle','期別名稱（封面下方）') + inp(p + '.title','內容頁標題') +
        inp(p + '.slug','網址代稱',{hint:'建立後盡量不要修改，避免已分享的新連結失效。'}) + inp(p + '.date','出版日期',{type:'date'}) +
        inp(p + '.summary','內容摘要',{textarea:true,full:true}) + imgField(p + '.cover','刊物封面') + inp(p + '.coverAlt','封面替代文字') +
        chk(p + '.hidden','暫時隱藏這一期') + '</div></div>' +
        '<div class="panel"><h2>各期內文</h2>' + richHtml(p + '.body') + '</div>' +
        '<div class="panel"><h2>補充照片與說明</h2>' + galleryField(p + '.gallery') + '</div>' +
        '<div class="panel"><h2>本期相關連結</h2><div class="grid2">' + inp(p + '.buyUrl','購買本期連結（選填）',{hint:'填商品頁網址；留空不顯示購買按鈕。'}) + inp(p + '.readingUrl','電子版／延伸閱讀連結（選填）',{hint:'填本期電子版或補充閱讀網址；留空不顯示。'}) + '</div></div>' +
        '<div class="row-acts"><button class="btn" type="button" data-act="back">← 回到山海集</button><button class="btn danger" type="button" data-act="delIssue" data-i="' + i + '">刪除此期</button></div>';
    }
    return head('山海集', '獨立管理各期刊物。按「編輯內容」修改封面、內文及照片；按箭頭調整網站的顯示順序。') +
      '<div class="panel"><h2>刊物整體介紹</h2><div class="grid2">' +
      inp('site.shanhaiji.text','介紹文字',{textarea:true,full:true}) + inp('site.shanhaiji.buyText','購買按鈕文字') + inp('site.shanhaiji.buyUrl','購買連結') +
      inp('site.shanhaiji.blogText','第二個按鈕文字') + inp('site.shanhaiji.blogUrl','第二個按鈕連結') + '</div></div>' +
      '<button class="btn primary" type="button" data-act="addIssue">＋ 新增一期</button>' +
      '<div class="list">' + list.map(function (x, i) {
        return '<div class="item"><div class="item-main">' + (x.cover ? '<img class="thumb" src="' + esc(imgSrc(x.cover)) + '" alt="">' : '') +
          '<div class="item-body"><div class="title">' + esc(x.cardTitle || x.title || '（未命名）') + (x.hidden ? '<span class="badge off">隱藏中</span>' : '') +
          '</div><div class="sub">' + esc(x.title || '') + '</div></div></div><div class="acts">' + moveBtns('shanhaiji',i) +
          '<button class="btn small" type="button" data-act="editIssue" data-i="' + i + '">編輯內容</button></div></div>';
      }).join('') + '</div>';
  }

  function viewBasic() {
    return head('基本資料', '網站基本資訊、WordPress 連線及搜尋頁內容。') +
      '<div class="panel"><div class="grid2">' + inp('site.name', '網站名稱（封面大字）') + inp('site.tagline', '副標') +
      inp('site.org', '協會名稱（左上角）', { full: true }) +
      inp('site.description', '網站簡介', { textarea: true, full: true, rows: 3, hint: '搜尋引擎與分享時使用。' }) + '</div></div>' +
      '<div class="panel"><h2>WordPress</h2><div class="grid2">' + inp('site.wordpressSite', 'WordPress 網址', { hint: '不含 https://，例如 huansia30.home.blog' }) +
      inp('site.wordpressBlogId', 'WordPress 網站 ID（選填）', { hint: 'Email 訂閱用，留空會自動查詢。' }) +
      inp('site.featuredCategories', '文章列表篩選列要顯示的分類（一行一個）', { lines: true, full: true, rows: 5 }) +
      inp('site.perPage', '文章列表每頁幾篇', { type: 'number' }) + '</div></div>' +
      '<div class="panel"><h2>搜尋頁內容</h2><div class="grid2">' +
      inp('site.ui.searchIntro','搜尋頁說明',{textarea:true,rows:2,full:true}) +
      inp('site.ui.searchPlaceholder','搜尋框範例',{full:true,hint:'可填與網站內容相關的關鍵字範例。'}) + '</div></div>';
  }

  function viewContent() {
    return head('圖示與頁尾設定', '維護標誌、共用配圖、點閱統計與頁尾內容。預約及搜尋說明請至對應項目修改。') +
      '<div class="panel"><h2>品牌與播放圖示</h2><div class="grid2">' + imgField('site.brand.logo','左上角標誌（留空顯示協會名稱）') + inp('site.brand.logoAlt','標誌替代文字') +
      imgField('site.brand.icon','瀏覽器分頁圖示') + imgField('site.visuals.playIcon','影片播放圖示（留空使用標準三角形）') + imgField('site.visuals.videoFallback','影片預設封面') + '</div></div>' +
      '<div class="panel"><h2>點閱統計與歷史基數</h2><p class="muted">累計＝搬站前基數＋GoatCounter 新站實際點閱。未填代碼或讀取失敗時只顯示舊站紀錄。公開數字可能因供應商快取延遲最多四小時。</p><div class="grid2">' +
      chk('site.statistics.show','顯示點閱數') + inp('site.statistics.historicalViews','搬站前歷史基數',{type:'number'}) +
      inp('site.statistics.mode','顯示方式',{select:[['combined','歷史基數＋新站實際點閱'],['historical','只顯示舊站歷史紀錄']]}) +
      inp('site.goatcounter','GoatCounter 站台代碼',{hint:'例如 mysite.goatcounter.com 填 mysite。另需在 GoatCounter 啟用 Allow adding visitor counts on your website。'}) +
      inp('site.statistics.allowedHosts','開始記錄點閱的網域（每行一個）',{lines:true,full:true,hint:'填 hs30.org.tw 與 www.hs30.org.tw，可避免 GitHub 測試流量混入。留空將不限制網域。'}) +
      inp('site.statistics.inactiveHostText','未計數網域的說明（可留空）',{full:true}) +
      chk('site.statistics.countEveryPageview','每次實際載入頁面均計一次（點閱次數，非不重複訪客）') +
      inp('site.statistics.label','累計標題') + inp('site.statistics.historicalLabel','舊站紀錄標題') + inp('site.statistics.unit','單位') +
      inp('site.statistics.breakdown','數字來源說明（可用 {base}、{live}）',{full:true}) + '</div></div>' +
      '<div class="panel"><h2>頁尾與訂閱</h2><div class="grid2">' + [
      ['subscribeTitle','訂閱標題'],['subscribeIntro','訂閱介紹'],['subscribeHint','訂閱說明'],['subscribeButton','訂閱按鈕'],['subscribePlaceholder','Email 欄位提示'],['contactTitle','聯絡標題'],['copyright','版權文字（可用 {year}、{org}）']
      ].map(function(x){return inp('site.footer.'+x[0],x[1]);}).join('') + '</div></div>';
  }

  function viewAboutGallery() {
    return head('關於我們與照片圖集','編輯協會介紹、精選照片與生活影像帶。圖集供影像帶選用，也可在其他內容中選取照片。') +
      '<div class="panel"><h2>關於我們</h2>' + inp('site.aboutPage.title','頁面標題') +
      '<p><a class="btn" href="' + esc(siteLink('?view=about')) + '" target="_blank" rel="noopener">在網站上看</a></p>' + richHtml('site.aboutPage.body') + '</div>' +
      '<div class="panel"><h2>關於我們：精選照片（最多三張）</h2>'+chk('site.aboutPage.featureShow','顯示精選照片')+'<p class="muted">第一張為大圖，其餘兩張為細節小圖；移除圖片即可減少張數。</p>'+
      (state.site.aboutPage.featurePhotos||[]).slice(0,3).map(function(x,i){var p='site.aboutPage.featurePhotos.'+i;return '<div class="panel"><h3>'+(i===0?'主要照片':'細節照片 '+i)+'</h3>'+imgField(p+'.image','照片')+'<div class="grid2">'+inp(p+'.alt','替代文字')+inp(p+'.caption','照片說明')+'</div></div>';}).join('')+'</div>'+
      '<div class="panel"><h2>老屋年份卡片</h2>'+chk('site.aboutPage.milestonesShow','顯示年份卡片')+inp('site.aboutPage.milestonesTitle','區塊標題')+
      (state.site.aboutPage.milestones||[]).map(function(x,i){var p='site.aboutPage.milestones.'+i;return '<div class="panel">'+imgField(p+'.image','年份照片（選填）')+'<div class="grid2">'+inp(p+'.alt','圖片替代文字')+inp(p+'.caption','圖片來源／說明',{hint:'AI 模擬圖請清楚標示「AI 生成示意」，實景照片可註明拍攝年份。'})+inp(p+'.year','年份')+inp(p+'.title','事件標題')+inp(p+'.text','說明',{textarea:true,full:true})+inp(p+'.href','相關文章連結（選填）',{full:true,hint:'例如 ?p=1701；留空維持純文字年份。'})+'</div></div>';}).join('')+'</div>'+
      '<div class="panel"><h2>生活影像帶（首頁與關於我們共用圖集）</h2><div class="grid2">' + chk('site.aboutPage.filmShow','在關於我們顯示生活影像帶') +
      inp('site.aboutPage.filmAlbum','使用哪個圖集',{select:state.site.photoCollections.map(function (x) { return [x.key,x.title]; })}) +
      inp('site.aboutPage.filmTitle','關於我們的影像帶標題') + inp('site.aboutPage.filmText','關於我們的影像帶說明（選填）',{textarea:true,full:true}) +
      inp('site.aboutPage.filmSeconds','橫向影像帶一輪秒數（電腦共用）',{type:'number',hint:'預設144秒；秒數越大越慢，手機預設手動滑動。不影響放大後每張4秒的輪播。'}) + '</div></div>' +
      state.site.photoCollections.map(function (album,i) {
        var p = 'site.photoCollections.' + i;
        return '<div class="panel"><h2>' + esc(album.title || '照片圖集') + '（' + (album.gallery || []).length + ' 張）</h2>' +
          inp(p + '.title','圖集名稱') + '<details><summary>展開照片，編輯順序與說明</summary>' + galleryField(p + '.gallery') + '</details></div>';
      }).join('');
  }

  function viewPhotos() {
    var refs = imageReferences(), used = refs, list = allImages();
    return head('照片庫', '一般照片自動壓縮至 300 KB 內，透明圖片至 1 MB 內，長邊最多 1600px；原始檔上限 20 MB。可用檔名或路徑搜尋。標示「使用中」代表目前編輯資料有引用；刪除前請確認其他頁面沒有使用。') +
      '<label class="btn primary upload">上傳新照片<input type="file" accept="image/*" multiple hidden data-act="libUpload"></label>' +
      '<label class="photo-search">搜尋照片檔名<input type="search" data-photo-search="main" value="' + esc(photoQuery) + '" placeholder="輸入檔名或路徑"></label><p class="muted" id="photoSearchStatus" aria-live="polite"></p>' +
      (list.length ? '<div class="lib">' + list.map(function (p) {
        return '<figure data-photo-name="' + esc(p) + '"><button type="button" class="photo-enlarge" data-act="previewPhoto" data-path="' + esc(p) + '" aria-label="放大查看 ' + esc(p.split('/').pop()) + '"><img src="' + esc(imgSrc(p)) + '" alt="' + esc(p.split('/').pop()) + '" loading="lazy"><span class="photo-enlarge-hint">放大查看</span></button><figcaption><span class="photo-filename" title="' + esc(p) + '">' + esc(p.split('/').pop()) + '</span>' +
          (pending[p] ? '<span class="badge warn">尚未發布</span>' : used[p] ? '<span class="badge">使用中</span>' : '<button class="btn danger small" type="button" data-act="delPhoto" data-path="' + esc(p) + '">刪除</button>') +
          photoUsageHtml(p,refs) + '</figcaption></figure>';
      }).join('') + '</div>' : '<p class="empty" style="margin-top:16px">還沒有照片。</p>') +
      (Object.keys(removed).length ? '<p class="notice" style="margin-top:16px">已標記刪除 ' + Object.keys(removed).length + ' 張照片，按「發布」後才會真的刪除。 <button type="button" class="btn small" data-act="undoPhotoDeletes">撤銷照片刪除</button></p>' : '');
  }

  function viewHistory() {
    return head('版本紀錄', '每次發布都會留下紀錄。改錯時，可以載入之前的版本，確認後再發布一次就能還原。') +
      '<div class="hist" id="hist"><p class="muted">讀取中…</p></div>';
  }
  function loadHistory() {
    var historyElement = $('#hist');
    gh(repoPath() + '/commits?path=data&per_page=30&sha=' + encodeURIComponent(auth.branch)).then(function (list) {
      if (!historyElement.isConnected) return;
      historyElement.innerHTML = list.map(function (c, i) {
        return '<div class="item"><div class="item-body"><div class="title">' + esc(c.commit.message.split('\n')[0]) + (i === 0 ? '<span class="badge">目前版本</span>' : '') + '</div>' +
          '<div class="sub">' + fmtTime(c.commit.author.date) + '　' + esc(c.commit.author.name) + '</div></div>' +
          '<div class="acts">' + (i > 0 ? '<button class="btn small" type="button" data-act="restore" data-sha="' + c.sha + '">載入這個版本</button>' : '') + '</div></div>';
      }).join('') || '<p class="muted">還沒有紀錄。</p>';
    }).catch(function (e) { if (historyElement.isConnected) historyElement.innerHTML = '<p class="notice bad">' + esc(ghError(e)) + '</p>'; });
  }
  function restore(sha) {
    if (isDirty() && !window.confirm('目前有尚未發布的修改，載入舊版本會蓋掉這些修改。確定嗎？')) return;
    Promise.all(FILES.map(function (f) {
      return gh(repoPath() + '/contents/data/' + f + '.json?ref=' + sha).then(function (r) { return JSON.parse(b64ToText(r.content)); });
    })).then(function (r) {
      FILES.forEach(function (f, i) { state[f] = r[i]; });
      normalize();
      editing = null;
      render();
      showDialog('已載入舊版本', '<p>舊版本的內容已載入到管理程式，<b>還沒有發布</b>。請到各項目檢查，確認無誤後按右上角「發布」，網站就會還原成這個版本。</p>');
    }).catch(function (e) { toast(ghError(e)); });
  }

  function showDialog(title, html) {
    $('#dlgTitle').textContent = title;
    $('#dlgBody').innerHTML = html;
    var d = $('#dlg');
    if (!d.open) d.showModal();
  }

  function showPhotoPreview(index) {
    if (!previewPhotos.length) return;
    previewIndex = (index + previewPhotos.length) % previewPhotos.length;
    var path = previewPhotos[previewIndex], image = $('#photoPreviewImage');
    $('#photoPreviewStatus').textContent = '讀取照片中…';
    image.onload = function () { $('#photoPreviewStatus').textContent = image.naturalWidth + ' × ' + image.naturalHeight + ' px'; };
    image.onerror = function () { $('#photoPreviewStatus').textContent = '照片無法載入，請關閉後重試。'; };
    image.alt = path.split('/').pop(); image.src = imgSrc(path);
    $('#photoPreviewName').textContent = path;
    $('#photoPreviewCount').textContent = (previewIndex + 1) + ' / ' + previewPhotos.length;
    $$('#photoPreview [data-preview-step]').forEach(function(b) { b.disabled = previewPhotos.length < 2; });
    if (!$('#photoPreview').open) $('#photoPreview').showModal();
  }
  $('#photoPreview').addEventListener('keydown', function(e) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); showPhotoPreview(previewIndex + (e.key === 'ArrowLeft' ? -1 : 1)); }
  });
  $('#photoPreview').addEventListener('click', function(e) {
    var step = e.target.closest('[data-preview-step]');
    if (step) showPhotoPreview(previewIndex + Number(step.dataset.previewStep));
    if (e.target === this) this.close();
  });
  $('#photoPreview').addEventListener('close', function() {
    var image = $('#photoPreviewImage'); image.onload = image.onerror = null; image.removeAttribute('src');
    previewPhotos = [];
  });

  /* ---------- 事件 ---------- */

  function listAt(path) { return getPath(state, path); }
  function move(path, i, d) {
    var l = listAt(path), j = i + d;
    if (j < 0 || j >= l.length) return;
    var x = l.splice(i, 1)[0];
    l.splice(j, 0, x);
    render();
  }

  document.addEventListener('input', function (e) {
    var t = e.target;
    if (t.hasAttribute('data-image-field')) {editImageField(t);return;}
    if (t.hasAttribute('data-fb')) { fbDraft[t.dataset.fb]=t.type==='checkbox'?t.checked:t.value; if(t.dataset.fb!=='confirmed'){fbDraft.confirmed=false;var confirmed=$('[data-fb="confirmed"]');if(confirmed)confirmed.checked=false;} return; }
    if (t.hasAttribute('data-photo-search')) {
      if (t.dataset.photoSearch === 'main') photoQuery = t.value; else pickerQuery = t.value;
      filterPhotos(t.dataset.photoSearch);
      return;
    }
    if (t.hasAttribute('data-bind')) {
      var v = t.type === 'checkbox' ? t.checked : t.type === 'number' ? (t.value === '' ? '' : Number(t.value)) : t.value;
      setPath(state, t.getAttribute('data-bind'), v);
      var sectionMatch=t.getAttribute('data-bind').match(/^site\.sections\.(\d+)\.show$/);
      if(sectionMatch&&state.site.sections[+sectionMatch[1]].key==='featured')state.site.featuredStory.show=!!v;
      markDirty();
    } else if (t.hasAttribute('data-bind-lines')) {
      setPath(state, t.getAttribute('data-bind-lines'), t.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean));
      markDirty();
    } else if (t.hasAttribute('data-day')) {
      state.site.visit.openDays = $$('[data-day]').filter(function (c) { return c.checked; }).map(function (c) { return +c.getAttribute('data-day'); });
      markDirty();
    } else if (t.hasAttribute('data-rich')) {
      if(selectedRichImage&&!selectedRichImage.isConnected)clearRichImageSelection();
      setPath(state, t.getAttribute('data-rich'), richValue(t));
      markDirty();
    }
  });
  document.addEventListener('change', function (e) {
    var t = e.target;
    // 會影響畫面結構的欄位，改完重畫
    if (t.matches('select[data-bind$=".type"], input[type=checkbox][data-bind]')) render();
    if (t.getAttribute('data-act') === 'libUpload' && t.files.length) {
      addUploads(t.files).then(function () { render(); toast('已加入照片庫，發布後生效'); }, function (err) { toast(err.message); });
    }
  });
  document.addEventListener('focusout', function (e) {
    var t = e.target;
    if (t.hasAttribute && t.hasAttribute('data-rich')) {
      // 整理貼上的格式
      var clean = richValue(t);
      setPath(state, t.getAttribute('data-rich'), clean);
    }
    if (t.matches && t.matches('[data-bind$=".title"]') && editing) {
      var h = $('#main h1');
      if (h) h.textContent = t.value || '新的項目';
    }
  });
  document.addEventListener('paste', function (e) {
    var ed = e.target.closest && e.target.closest('.rich');
    if (!ed) return;
    var html = e.clipboardData.getData('text/html');
    var txt = e.clipboardData.getData('text/plain');
    e.preventDefault();
    if (html) document.execCommand('insertHTML', false, sanitize(html));
    else document.execCommand('insertHTML', false, esc(txt).split(/\n{2,}/).map(function (p) { return '<p>' + p.replace(/\n/g, '<br>') + '</p>'; }).join(''));
  });

  document.addEventListener('click', function (e) {
    var clickedImage=e.target.closest&&e.target.closest('.rich img');
    if(clickedImage){e.preventDefault();selectRichImage(clickedImage);return;}
    var imageButton=e.target.closest&&e.target.closest('[data-image-act]');
    if(imageButton){e.preventDefault();imageAction(imageButton.dataset.imageAct);return;}
    if(e.target.closest&&e.target.closest('.rich')&&!e.target.closest('img'))clearRichImageSelection();
    var t = e.target.closest('button, [data-act]');
    if (!t) return;
    // 先把編輯器的內容存好，再做會改變清單順序的動作
    if (!t.hasAttribute('data-cmd')) syncRich();
    if (publishing && (t.closest('#main,#tabs') || t.hasAttribute('data-act'))) return;
    if (t.hasAttribute('data-tab')) { tab = t.getAttribute('data-tab'); editing = null; render(); window.scrollTo(0, 0); return; }
    if (t.hasAttribute('data-cmd')) { e.preventDefault(); richCommand(t); return; }
    if (t.hasAttribute('data-close')) { t.closest('dialog').close(); return; }
    if (t.hasAttribute('data-pick')) {
      var p = t.getAttribute('data-pick');
      if($('#picker').dataset.multi==='1'){var at=pickerSelected.indexOf(p);if(at>=0)pickerSelected.splice(at,1);else pickerSelected.push(p);updatePickerSelection();}
      else finishPicker([p]);
      return;
    }
    var act = t.getAttribute('data-act');
    if (!act) return;
    var i = +t.getAttribute('data-i');
    var path = t.getAttribute('data-path');
    var blank = { slug: '', title: '', summary: '', cover: '', body: '', gallery: [], relatedCategory: '', relatedTag: '', hidden: false };
    switch (act) {
      case 'pickerConfirm': if(pickerSelected.length)finishPicker(pickerSelected.slice());return;
      case 'quickTask': quickTask(t.dataset.task); break;
      case 'openFbImport': tab='fbImport'; editing=null; render(); window.scrollTo(0,0); break;
      case 'readFacebook': readFacebook(); break;
      case 'fbCover': openPicker(function(paths){fbDraft.cover=paths[0];fbDraft.confirmed=false;render();}); break;
      case 'fbDownloadCover': downloadFacebookCover(); break;
      case 'createFbStory': createFbStory(); break;
      case 'editPhotoUsage': editPhotoUsage(path); break;
      case 'confirmPublish': $('#dlg').close(); publish(); break;
      case 'previewPhoto':
        previewPhotos = $$('#main figure[data-photo-name]').filter(function(row) { return !row.hidden; }).map(function(row) {return row.dataset.photoName;});
        var previewPosition = previewPhotos.indexOf(path);
        if (previewPosition >= 0) showPhotoPreview(previewPosition);
        break;
      case 'edit': editing = { list: tab, i: i }; render(); window.scrollTo(0, 0); break;
      case 'back': editing = null; render(); break;
      case 'addItem':
        var item = clone(blank);
        if (tab === 'services') { item.audience = ''; item.duration = ''; item.capacity = ''; item.fee = ''; item.bookingUrl = ''; }
        else if (tab === 'media') { item = { slug: '', title: '', outlet: '', date: today(), url: '', summary: '', cover: '', body: '', hidden: false }; }
        else item.mapUrl = '';
        state[tab].push(item);
        editing = { list: tab, i: state[tab].length - 1 };
        render();
        break;
      case 'delItem':
        if (!window.confirm('確定要刪除「' + (state[tab][i].title || '這個項目') + '」嗎？按發布後才會真的刪除。')) return;
        state[tab].splice(i, 1);
        editing = null;
        render();
        break;
      case 'delRow':
        if (!window.confirm('確定要刪除嗎？')) return;
        listAt(t.getAttribute('data-list')).splice(i, 1);
        render();
        break;
      case 'move': move(t.getAttribute('data-list'), i, +t.getAttribute('data-d')); break;
      case 'addExplore': state.site.exploreCards.push({title:'新入口',description:'',href:'',cover:'',coverAlt:'',icon:'',newTab:false,hidden:false}); render(); break;
      case 'editIssue': editing = {list:'shanhaiji',i:i}; render(); window.scrollTo(0,0); break;
      case 'addIssue':
        state.shanhaiji.push({title:'新一期山海集',cardTitle:'新一期',slug:'',date:'',summary:'',cover:'',coverAlt:'',body:'',gallery:[],buyUrl:'',readingUrl:'',hidden:false});
        editing = {list:'shanhaiji',i:state.shanhaiji.length-1}; render(); window.scrollTo(0,0); break;
      case 'delIssue':
        if (!window.confirm('確定刪除這一期山海集？發布後才會更新網站。')) return;
        state.shanhaiji.splice(i,1); editing=null; render(); break;
      case 'addVideo': state.videos.unshift({ title: '', url: '', description: '', hidden: false }); render(); break;
      case 'addClosure':
        var date = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
        var nextDate = new Date(Date.parse(date + 'T00:00:00+08:00') + 86400000 + 28800000).toISOString().slice(0, 10);
        state.site.visit.closures.push({start:date + 'T00:00',end:nextDate + 'T00:00',reason:''});
        render();
        break;
      case 'addEvent': state.events.unshift({ title: '', date: today(), end: '', time: '', place: '陳家古厝', note: '', link: '', service: '' }); render(); break;
      case 'sortEvents': state.events.sort(function (a, b) { return (a.date || '') < (b.date || '') ? -1 : 1; }); render(); break;
      case 'clearPast':
        if (!window.confirm('刪除所有已結束的活動？')) return;
        state.events = state.events.filter(function (ev) { return !ev.date || (ev.end || ev.date) >= today(); });
        render();
        break;
      case 'addNav': state.site.nav.push({ label: '新項目', type: 'url', target: '' }); render(); break;
      case 'addNavChild': listAt(path).push({ label: '', type: 'service', target: '' }); render(); break;
      case 'pickUrl': {
        var u = ($('#pickerUrl').value || '').trim();
        var local = ContentSettings.imagePath(u);
        if (!local) { toast('請使用 uploads/ 開頭的照片庫相對路徑，或先上傳照片'); break; }
        if($('#picker').dataset.multi==='1'){if(allImages().indexOf(local)<0){toast('照片庫找不到這個路徑，請先上傳照片。');break;}if(pickerSelected.indexOf(local)<0)pickerSelected.push(local);updatePickerSelection();}
        else finishPicker([local]);
        break;
      }
      case 'pickImg': openPicker(function (ps) { setPath(state, path, ps[0]); render(); }); break;
      case 'clearImg': setPath(state, path, ''); render(); break;
      case 'galAdd': openPicker(function (ps) { listAt(path).push.apply(listAt(path), ps.map(function(image){return {image:image,alt:'',caption:''};})); render(); }, true); break;
      case 'galDel': listAt(path).splice(i, 1); render(); break;
      case 'galMove': move(path, i, +t.getAttribute('data-d')); break;
      case 'delPhoto':
        if (usedImages()[path]) { toast('照片仍被內容引用，請先移除引用再刪除。'); break; }
        if (!window.confirm('確定標記刪除此照片？發布前可撤銷。')) break;
        if (pending[path]) delete pending[path]; else removed[path] = 1;
        render();
        break;
      case 'undoPhotoDeletes': removed = {}; render(); break;
      case 'restore': restore(t.getAttribute('data-sha')); break;
      case 'reload': $('#dlg').close(); boot(); break;
    }
    if (act !== 'edit' && act !== 'editIssue' && act !== 'back' && act !== 'previewPhoto') markDirty();
  });

  // 清單拖曳排序
  var drag = null;
  document.addEventListener('dragstart', function (e) {
    var it = e.target.closest && e.target.closest('.item[data-list]');
    if (!it || !e.target.classList || !e.target.classList.contains('grip')) return;
    drag = { list: it.getAttribute('data-list'), i: +it.getAttribute('data-i') };
    it.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  document.addEventListener('dragover', function (e) {
    var it = e.target.closest && e.target.closest('.item[data-list]');
    if (!drag || !it || it.getAttribute('data-list') !== drag.list) return;
    e.preventDefault();
    $$('.item.over').forEach(function (x) { x.classList.remove('over'); });
    it.classList.add('over');
  });
  document.addEventListener('drop', function (e) {
    var it = e.target.closest && e.target.closest('.item[data-list]');
    if (!drag || !it || it.getAttribute('data-list') !== drag.list) return;
    e.preventDefault();
    var to = +it.getAttribute('data-i');
    var l = listAt(drag.list);
    var x = l.splice(drag.i, 1)[0];
    l.splice(to, 0, x);
    drag = null;
    render();
  });
  document.addEventListener('dragend', function () {
    drag = null;
    $$('.dragging,.over').forEach(function (x) { x.classList.remove('dragging', 'over'); });
  });

  $('#pickerFile').addEventListener('change', function () {
    var input = this;
    var requestGeneration=pickerGeneration;
    if (!input.files.length) return;
    addUploads(input.files).then(function (paths) {
      input.value = '';
      if(!$('#picker').open||requestGeneration!==pickerGeneration){toast('照片已加入照片庫，尚未插入內文。');if($('#picker').open)drawPickerLib();else if(tab==='photos')render();return;}
      if($('#picker').dataset.multi==='1'){paths.forEach(function(p){if(pickerSelected.indexOf(p)<0)pickerSelected.push(p);});drawPickerLib();toast('照片已加入並勾選，按「插入已選照片」確認。');}
      else finishPicker(paths.slice(0,1));
    }, function (err) { toast(err.message); });
  });
  $('#publishBtn').addEventListener('click', requestPublish);
  $('#logoutBtn').addEventListener('click', function () {
    if (uploading || publishing || fbBusy) { toast('正在讀取貼文、處理照片或發布，請稍候。'); return; }
    if ((isDirty() || fbDraft.text) && !window.confirm('有尚未發布的修改或尚未建立的匯入內容，結束後會遺失。確定結束嗎？')) return;
    var button=this;button.disabled=true;
    fetch('/local/stop',{method:'POST',headers:{'X-USB-Session':USB.session}}).then(function(r){if(!r.ok)throw new Error('結束失敗');return r.json();}).then(function(){
      auth=null;
      document.body.innerHTML='<main class="portable-ended"><h1>USB 管理程式已結束</h1><p>可以關閉本頁，並使用 Windows 的安全退出功能移除 USB。</p></main>';
    }).catch(function(){button.disabled=false;toast('未能結束，請關閉啟動時的管理程式視窗。');});
  });
  window.addEventListener('beforeunload', function (e) {
    if (auth && (isDirty() || uploading || fbDraft.text || fbBusy)) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ---------- 登入與啟動 ---------- */

  function boot() {
    $('#boot').hidden = false;
    $('#boot').textContent = '從 GitHub 載入資料中…';
    loadAll().then(function () {
      $('#boot').hidden = true;
      $('#portableError').hidden = true;
      $('#app').hidden = false;
      render();
    }).catch(function (e) {
      $('#boot').hidden = true;
      $('#app').hidden = true;
      $('#portableError').hidden = false;
      var el = $('#portableErrorText');
      el.textContent = e.status ? ghError(e) : '載入失敗：' + e.message;
      el.hidden = false;
    });
  }

  (function start() {
    window.USB_ADMIN_READY.then(function(config){
      USB=config;
      auth={owner:config.owner,repo:config.repo};
      $('#portableRepo').textContent=config.owner+'/'+config.repo;
      $('#publicSite').href=config.siteUrl;
      boot();
    }).catch(function(){
      $('#boot').hidden=true;
      $('#portableError').hidden=false;
      $('#portableErrorText').textContent='本機服務未連線。請使用 USB 中的「啟動管理程式.cmd」，不要直接雙擊 HTML。';
    });
  })();
})();

// Responsive stacked photo mosaic; generated styles are never stored as article content.
(function(){
 var pending=false, observed=new WeakSet();
 var ro=window.ResizeObserver?new ResizeObserver(schedule):null;
 function set(el,key,value){if(key.indexOf('--')===0){if(el.style.getPropertyValue(key)!==value)el.style.setProperty(key,value);}else if(el.style[key]!==value)el.style[key]=value;}
 function layout(){pending=false;document.querySelectorAll('[data-image-columns="mosaic"]').forEach(function(album){
  if(ro&&!observed.has(album)){ro.observe(album);observed.add(album);}
  var width=album.clientWidth;if(!width)return;
  var photos=Array.from(album.children).filter(function(f){return f.tagName==='FIGURE';}).map(function(f){var im=f.querySelector('img');return {f:f,r:im&&im.naturalWidth?Math.max(.15,Math.min(8,im.naturalWidth/im.naturalHeight)):1.4,caption:0};});
  var gap=Number(album.getAttribute('data-image-gap'))||8,top=0;
  for(var start=0;start<photos.length;){
   var count=Math.min(width<480?4:6,photos.length-start), sizes=count===6?[2,1,2,1]:count===5?[2,1,2]:count===4?(width<480?[2,2]:[1,2,1]):count===3?[1,2]:count===2?[1,1]:[1];
   var columns=[],index=start;
   sizes.forEach(function(n){columns.push(photos.slice(index,index+n));index+=n;});
   var height=0,widths=[];
   // Caption measurements participate in the same column-height calculation.
   for(var pass=0;pass<4;pass++){
    var denominator=0,extra=0;
    columns.forEach(function(col){var inv=col.reduce(function(a,x){return a+1/x.r;},0),c=col.reduce(function(a,x){return a+x.caption;},0)+gap*(col.length-1);denominator+=1/inv;extra+=c/inv;});
    height=(width-gap*(columns.length-1)+extra)/denominator;
    widths=columns.map(function(col){var inv=col.reduce(function(a,x){return a+1/x.r;},0),c=col.reduce(function(a,x){return a+x.caption;},0)+gap*(col.length-1);return Math.max(1,(height-c)/inv);});
    columns.forEach(function(col,i){col.forEach(function(x){set(x.f,'--mosaic-width',widths[i].toFixed(3)+'px');var cap=x.f.querySelector('figcaption');x.caption=cap?cap.getBoundingClientRect().height+parseFloat(getComputedStyle(cap).marginTop||0)+parseFloat(getComputedStyle(cap).marginBottom||0):0;});});
   }
   var left=0,bottom=top;
   columns.forEach(function(col,i){var y=top;col.forEach(function(x){set(x.f,'left',left.toFixed(3)+'px');set(x.f,'top',y.toFixed(3)+'px');y+=widths[i]/x.r+x.caption+gap;});bottom=Math.max(bottom,y-gap);left+=widths[i]+gap;});
   top=bottom+gap;start+=count;
  }
  set(album,'height',Math.max(0,top-gap).toFixed(3)+'px');
 });}
 function schedule(){if(!pending){pending=true;requestAnimationFrame(layout);}}
 document.addEventListener('load',function(e){if(e.target.tagName==='IMG')schedule();},true);
 window.addEventListener('resize',schedule);
 new MutationObserver(function(records){records.forEach(function(record){if(record.type==='attributes'&&record.attributeName==='data-image-columns'&&record.target.getAttribute('data-image-columns')!=='mosaic'){record.target.style.removeProperty('height');Array.from(record.target.children).forEach(function(f){['left','top','width','flex-basis'].forEach(function(k){f.style.removeProperty(k);});});}});schedule();}).observe(document.documentElement,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['src','data-image-columns','data-image-gap','hidden','class']});
 if(document.fonts)document.fonts.ready.then(schedule);
 schedule();
})();
