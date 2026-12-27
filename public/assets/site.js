(function () {
  document.documentElement.classList.add('js-enabled');

  // The language menu is a <details>, so the platform handles opening it and
  // the keyboard. It does not handle the two things a menu still owes you:
  // Escape, and a click anywhere else.
  function closeLanguageMenus(focusSummary) {
    document.querySelectorAll('details.lang-menu[open]').forEach(function (menu) {
      menu.open = false;
      if (focusSummary) {
        var summary = menu.querySelector('summary');
        if (summary) summary.focus();
      }
    });
  }

  document.addEventListener('click', function (event) {
    document.querySelectorAll('details.lang-menu[open]').forEach(function (menu) {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') closeLanguageMenus(true);
  });

  // The header is sticky, so it needs to know when it is actually overlaying
  // content — a permanent rule under a header sitting on its own hero is a line
  // drawn for no reason. A sentinel beats a scroll listener: no work per frame.
  var header = document.querySelector('.site-header');
  if (header && 'IntersectionObserver' in window) {
    var sentinel = document.createElement('div');
    sentinel.setAttribute('aria-hidden', 'true');
    sentinel.style.cssText = 'position:absolute;top:0;height:1px;width:1px';
    document.body.prepend(sentinel);
    new IntersectionObserver(function (entries) {
      header.classList.toggle('is-stuck', !entries[0].isIntersecting);
    }).observe(sentinel);
  }

  // The scroll-reveal observer that used to live here faded in every block on
  // the page with the same entrance, which reads as a page loading slowly
  // rather than as anything authored. The one animated moment left is the
  // hero, and it is CSS on load.
})();
