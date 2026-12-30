(function () {
  'use strict';

  var docEl = document.documentElement;
  var body = document.body;

  // 1. Theme toggle
  var themeToggle = document.getElementById('theme-toggle');
  if (themeToggle) {
    themeToggle.addEventListener('click', function () {
      var next = docEl.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      docEl.setAttribute('data-theme', next);
      try { localStorage.setItem('blog-theme', next); } catch (e) {}
    });
  }

  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onSchemeChange = function (e) {
      var saved = null;
      try { saved = localStorage.getItem('blog-theme'); } catch (err) {}
      if (!saved) {
        docEl.setAttribute('data-theme', e.matches ? 'dark' : 'light');
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onSchemeChange);
  }

  // 2. Mobile menu toggle
  var menuToggle = document.getElementById('menu-toggle');
  var mobileNav = document.getElementById('mobile-nav');
  if (menuToggle && mobileNav) {
    menuToggle.addEventListener('click', function () {
      var expanded = menuToggle.getAttribute('aria-expanded') === 'true';
      menuToggle.setAttribute('aria-expanded', String(!expanded));
      mobileNav.hidden = expanded;
    });
  }

  // Helpers
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function syncModalLock() {
    var anyOpen = ['search-modal', 'wechat-modal', 'lightbox'].some(function (id) {
      var el = document.getElementById(id);
      return el && !el.hidden;
    });
    body.classList.toggle('modal-open', anyOpen);
  }

  // 3. Full-site search modal
  var searchModal = document.getElementById('search-modal');
  var searchTrigger = document.getElementById('search-trigger');
  var searchClose = document.getElementById('search-close');
  var searchInput = document.getElementById('search-input');
  var searchResults = document.getElementById('search-results');
  var mainScript = document.getElementById('main-script');
  var searchUrl = (mainScript && mainScript.getAttribute('data-search-url')) || '/search.json';
  var searchIndex = null;
  var searchLoading = false;
  var selectedIdx = -1;

  function loadSearchIndex() {
    if (searchIndex || searchLoading) return;
    searchLoading = true;
    fetch(searchUrl)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        searchIndex = Array.isArray(data) ? data : [];
        searchLoading = false;
        renderSearch(searchInput ? searchInput.value : '');
      })
      .catch(function () {
        searchLoading = false;
        if (searchResults) {
          searchResults.innerHTML = '<div class="search-empty">搜索索引加载失败，请稍后重试</div>';
        }
      });
  }

  function highlightTerms(text, terms) {
    var safe = escapeHtml(text);
    terms.forEach(function (term) {
      if (!term) return;
      var re = new RegExp('(' + escapeRegExp(escapeHtml(term)) + ')', 'gi');
      safe = safe.replace(re, '<mark>$1</mark>');
    });
    return safe;
  }

  function buildSnippet(content, terms) {
    if (!content) return '';
    var lower = content.toLowerCase();
    var pos = -1;
    for (var i = 0; i < terms.length; i++) {
      var idx = lower.indexOf(terms[i].toLowerCase());
      if (idx !== -1 && (pos === -1 || idx < pos)) pos = idx;
    }
    var start = pos > 40 ? pos - 40 : 0;
    var slice = content.slice(start, start + 130);
    if (start > 0) slice = '…' + slice;
    if (start + 130 < content.length) slice += '…';
    return highlightTerms(slice, terms);
  }

  function renderSearch(query) {
    if (!searchResults) return;
    var q = (query || '').trim();
    selectedIdx = -1;

    if (!searchIndex) {
      searchResults.innerHTML = '<div class="search-hint">正在加载文章索引…</div>';
      return;
    }

    if (!q) {
      var recent = searchIndex.slice(0, 6);
      searchResults.innerHTML = recent.map(function (item) {
        return '<a class="search-result-item" href="' + escapeHtml(item.url) + '">' +
          '<div class="search-result-top">' +
          '<span class="search-result-title">' + escapeHtml(item.title) + '</span>' +
          '<span class="search-result-date">' + escapeHtml(item.date) + '</span>' +
          '</div>' +
          '<p class="search-result-snippet">' + escapeHtml((item.content || '').slice(0, 95)) + '…</p>' +
          '</a>';
      }).join('');
      return;
    }

    var terms = q.split(/\s+/).filter(Boolean);
    var matches = [];

    searchIndex.forEach(function (item) {
      var titleL = (item.title || '').toLowerCase();
      var tagsL = (item.tags || []).join(' ').toLowerCase();
      var contentL = (item.content || '').toLowerCase();
      var score = 0;

      for (var i = 0; i < terms.length; i++) {
        var t = terms[i].toLowerCase();
        var hit = false;
        if (titleL.indexOf(t) !== -1) { score += 10; hit = true; }
        if (tagsL.indexOf(t) !== -1) { score += 6; hit = true; }
        if (contentL.indexOf(t) !== -1) { score += 2; hit = true; }
        if (!hit) return;
      }
      matches.push({ item: item, score: score });
    });

    matches.sort(function (a, b) { return b.score - a.score; });

    if (!matches.length) {
      searchResults.innerHTML = '<div class="search-empty">未找到与「' + escapeHtml(q) + '」相关的文章</div>';
      return;
    }

    searchResults.innerHTML = matches.slice(0, 15).map(function (m) {
      var item = m.item;
      var tagsHtml = (item.tags || []).map(function (t) {
        return '<span>' + highlightTerms(t, terms) + '</span>';
      }).join('');
      return '<a class="search-result-item" href="' + escapeHtml(item.url) + '">' +
        '<div class="search-result-top">' +
        '<span class="search-result-title">' + highlightTerms(item.title, terms) + '</span>' +
        '<span class="search-result-date">' + escapeHtml(item.date) + '</span>' +
        '</div>' +
        '<p class="search-result-snippet">' + buildSnippet(item.content, terms) + '</p>' +
        (tagsHtml ? '<div class="search-result-tags">' + tagsHtml + '</div>' : '') +
        '</a>';
    }).join('');
  }

  function openSearch() {
    if (!searchModal) return;
    searchModal.hidden = false;
    syncModalLock();
    loadSearchIndex();
    if (searchInput) {
      searchInput.focus();
      searchInput.select();
      renderSearch(searchInput.value);
    }
  }

  function closeSearch() {
    if (!searchModal) return;
    searchModal.hidden = true;
    syncModalLock();
  }

  if (searchTrigger) searchTrigger.addEventListener('click', openSearch);
  if (searchClose) searchClose.addEventListener('click', closeSearch);
  if (searchModal) {
    searchModal.addEventListener('click', function (e) {
      if (e.target === searchModal) closeSearch();
    });
  }
  if (searchInput) {
    searchInput.addEventListener('input', function () {
      renderSearch(searchInput.value);
    });
    searchInput.addEventListener('keydown', function (e) {
      var items = searchResults ? searchResults.querySelectorAll('.search-result-item') : [];
      if (!items.length) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedIdx = (selectedIdx + 1) % items.length;
        updateSelected(items);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedIdx = (selectedIdx - 1 + items.length) % items.length;
        updateSelected(items);
      } else if (e.key === 'Enter' && selectedIdx >= 0 && items[selectedIdx]) {
        e.preventDefault();
        window.location.href = items[selectedIdx].getAttribute('href');
      }
    });
  }

  function updateSelected(items) {
    items.forEach(function (el, idx) {
      var active = idx === selectedIdx;
      el.classList.toggle('is-selected', active);
      if (active) el.scrollIntoView({ block: 'nearest' });
    });
  }

  // 4. WeChat QR modal
  var wechatModal = document.getElementById('wechat-modal');
  var wechatClose = document.getElementById('wechat-close');
  var wechatQrImg = document.getElementById('wechat-qr-img');

  document.querySelectorAll('[data-wechat-modal]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (!wechatModal || !wechatQrImg) return;
      wechatQrImg.src = btn.getAttribute('data-wechat-modal');
      wechatModal.hidden = false;
      syncModalLock();
    });
  });

  function closeWechat() {
    if (!wechatModal) return;
    wechatModal.hidden = true;
    syncModalLock();
  }

  if (wechatClose) wechatClose.addEventListener('click', closeWechat);
  if (wechatModal) {
    wechatModal.addEventListener('click', function (e) {
      if (e.target === wechatModal) closeWechat();
    });
  }

  // 5. Image Lightbox + lazy loading
  var lightbox = document.getElementById('lightbox');
  var lightboxImg = document.getElementById('lightbox-img');
  var lightboxCaption = document.getElementById('lightbox-caption');
  var lightboxClose = document.getElementById('lightbox-close');

  function closeLightbox() {
    if (!lightbox) return;
    lightbox.hidden = true;
    syncModalLock();
  }

  if (lightboxClose) lightboxClose.addEventListener('click', closeLightbox);
  if (lightbox) {
    lightbox.addEventListener('click', function (e) {
      if (e.target === lightbox) closeLightbox();
    });
  }

  document.querySelectorAll('.prose img').forEach(function (img) {
    if (!img.hasAttribute('loading')) img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    if (img.classList.contains('about-qrcode')) return;
    img.addEventListener('click', function () {
      if (!lightbox || !lightboxImg) return;
      lightboxImg.src = img.currentSrc || img.src;
      lightboxImg.alt = img.alt || '';
      if (lightboxCaption) {
        lightboxCaption.textContent = img.alt || '';
        lightboxCaption.hidden = !img.alt;
      }
      lightbox.hidden = false;
      syncModalLock();
    });
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (searchModal && !searchModal.hidden) closeSearch();
      else openSearch();
    } else if (e.key === 'Escape') {
      closeSearch();
      closeWechat();
      closeLightbox();
    }
  });

  // 6. Code block language badge + copy button
  var langNames = {
    java: 'Java',
    kotlin: 'Kotlin',
    kt: 'Kotlin',
    cpp: 'C++',
    'c++': 'C++',
    c: 'C',
    dart: 'Dart',
    swift: 'Swift',
    objc: 'Objective-C',
    'objective-c': 'Objective-C',
    groovy: 'Groovy',
    gradle: 'Gradle',
    xml: 'XML',
    html: 'HTML',
    css: 'CSS',
    scss: 'SCSS',
    js: 'JavaScript',
    javascript: 'JavaScript',
    jsx: 'JSX',
    ts: 'TypeScript',
    typescript: 'TypeScript',
    tsx: 'TSX',
    markdown: 'Markdown',
    md: 'Markdown',
    json: 'JSON',
    yaml: 'YAML',
    yml: 'YAML',
    sh: 'Shell',
    bash: 'Bash',
    shell: 'Shell',
    sql: 'SQL',
    python: 'Python',
    py: 'Python',
    ruby: 'Ruby',
    plaintext: 'Text',
    text: 'Text'
  };

  function detectLang(block) {
    var classes = (block.className || '').split(/\s+/);
    for (var i = 0; i < classes.length; i++) {
      if (classes[i].indexOf('language-') === 0) {
        var raw = classes[i].slice(9).toLowerCase();
        return langNames[raw] || raw;
      }
    }
    return 'Code';
  }

  function copyText(text, btn) {
    var onDone = function () {
      btn.textContent = '已复制';
      btn.classList.add('is-copied');
      setTimeout(function () {
        btn.textContent = '复制';
        btn.classList.remove('is-copied');
      }, 1800);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onDone).catch(function () {
        fallbackCopy(text, onDone);
      });
    } else {
      fallbackCopy(text, onDone);
    }
  }

  function fallbackCopy(text, cb) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    body.removeChild(ta);
    cb();
  }

  document.querySelectorAll('.prose div.highlighter-rouge').forEach(function (block) {
    if (block.parentElement && block.parentElement.classList.contains('code-block-wrapper')) return;
    var wrapper = document.createElement('div');
    wrapper.className = 'code-block-wrapper';

    var header = document.createElement('div');
    header.className = 'code-block-header';

    var langSpan = document.createElement('span');
    langSpan.className = 'code-lang';
    langSpan.textContent = detectLang(block);

    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', function () {
      var codeEl = block.querySelector('td.rouge-code pre') || block.querySelector('pre code') || block.querySelector('pre');
      if (codeEl) copyText(codeEl.innerText || codeEl.textContent || '', copyBtn);
    });

    header.appendChild(langSpan);
    header.appendChild(copyBtn);

    block.parentNode.insertBefore(wrapper, block);
    wrapper.appendChild(header);
    wrapper.appendChild(block);
  });

  // 7. Wrap prose tables for responsive horizontal scrolling
  document.querySelectorAll('.prose table').forEach(function (table) {
    if (table.classList.contains('rouge-table')) return;
    if (table.parentElement && table.parentElement.classList.contains('table-wrap')) return;
    var wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  });

  // 8. Heading anchor links
  document.querySelectorAll('.prose h2[id], .prose h3[id], .prose h4[id]').forEach(function (heading) {
    var anchor = document.createElement('a');
    anchor.className = 'heading-anchor';
    anchor.href = '#' + heading.id;
    anchor.setAttribute('aria-label', '锚点链接');
    anchor.textContent = '#';
    heading.appendChild(anchor);
  });

  // 9. Reading progress bar, back-to-top FAB, TOC scroll-spy
  var progressBar = document.getElementById('reading-progress');
  var backToTopBtn = document.getElementById('back-to-top');
  var tocNav = document.getElementById('toc-nav');
  var tocLinks = tocNav ? Array.prototype.slice.call(tocNav.querySelectorAll('a[href^="#"]')) : [];
  var tocTargets = tocLinks.map(function (link) {
    var id = decodeURIComponent(link.getAttribute('href').slice(1));
    return { link: link, el: document.getElementById(id) };
  }).filter(function (pair) { return Boolean(pair.el); });

  if (backToTopBtn) {
    backToTopBtn.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  var ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(function () {
      var scrollTop = window.pageYOffset || docEl.scrollTop || 0;

      if (progressBar) {
        var docHeight = docEl.scrollHeight - window.innerHeight;
        var pct = docHeight > 0 ? Math.min(100, Math.max(0, (scrollTop / docHeight) * 100)) : 0;
        progressBar.style.width = pct + '%';
      }

      if (backToTopBtn) {
        backToTopBtn.classList.toggle('is-visible', scrollTop > 360);
      }

      if (tocTargets.length) {
        var activePair = tocTargets[0];
        var offset = 110;
        for (var i = 0; i < tocTargets.length; i++) {
          if (tocTargets[i].el.getBoundingClientRect().top <= offset) {
            activePair = tocTargets[i];
          } else {
            break;
          }
        }
        tocTargets.forEach(function (pair) {
          pair.link.classList.toggle('is-active', pair === activePair);
        });
      }

      ticking = false;
    });
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
})();
