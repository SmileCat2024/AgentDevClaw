// 拉取 GitHub 最新 Release，把下载按钮指向安装包直链并显示版本信息。
// 失败（离线、API 限流、网络拦截）时保持 HTML 里的回退链接：仓库的 releases/latest 页面。
(function () {
  'use strict';

  var REPO = 'SmileCat2024/AgentDevClaw';
  var API = 'https://api.github.com/repos/' + REPO + '/releases/latest';
  var buttons = document.querySelectorAll('.js-release-download');
  var metas = [
    document.getElementById('release-meta'),
    document.getElementById('release-meta-detail')
  ];

  if (!window.fetch || !buttons.length) return;

  var controller = typeof window.AbortController === 'function' ? new AbortController() : null;
  var timer = setTimeout(function () {
    if (controller) controller.abort();
  }, 5000);

  fetch(API, {
    signal: controller ? controller.signal : undefined,
    headers: { Accept: 'application/vnd.github+json' }
  })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (release) {
      var assets = release.assets || [];
      var asset = null;
      for (var i = 0; i < assets.length; i++) {
        if (/-setup\.exe$/i.test(assets[i].name)) { asset = assets[i]; break; }
      }
      if (!asset) return;

      for (var j = 0; j < buttons.length; j++) {
        buttons[j].href = asset.browser_download_url;
      }

      var mb = Math.round(asset.size / 1024 / 1024);
      var date = (release.published_at || '').slice(0, 10);
      for (var k = 0; k < metas.length; k++) {
        var el = metas[k];
        if (!el) continue;
        el.textContent = '最新版本 ' + release.tag_name + ' · ' + mb + ' MB · ' + date;
        el.hidden = false;
      }
    })
    .catch(function () {
      // 保留回退链接
    })
    .then(function () {
      clearTimeout(timer);
    });
})();
