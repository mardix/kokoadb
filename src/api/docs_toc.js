// Search documentation sections without changing the article or its anchors.
(() => {
  const toc = document.querySelector('.docs-toc');
  const input = document.getElementById('docs-search');
  const empty = toc.querySelector('.docs-search-empty');
  document.querySelector('.docs-back-to-top').addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  });
  const normalize = (text) => text.toLowerCase().replace(/[_-]+/g, ' ').trim();
  const entries = Array.from(toc.querySelectorAll('li'), (item) => {
    const link = item.querySelector(':scope > a, :scope > details > summary > a');
    return { item, link, title: normalize(link.textContent), branch: item.querySelector(':scope > details') };
  });
  const branches = entries.filter(({ branch }) => branch);
  const byAnchor = new Map(entries.map((entry) => [entry.link.getAttribute('href'), entry]));
  const article = document.querySelector('.docs-layout > main');
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.nodeType === Node.ELEMENT_NODE && node.matches('script, style, [hidden]')
      ? NodeFilter.FILTER_REJECT
      : NodeFilter.FILTER_ACCEPT,
  });
  let section;
  // A subsection owns its own text, so matches link to the nearest indexed heading.
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (section) (section.text ??= []).push(node.textContent);
    } else if (node.matches('h1, h2, h3, h4, h5')) {
      section = byAnchor.get(`#${node.id}`);
    }
  }
  for (const entry of entries) {
    entry.content = normalize(entry.text?.join(' ') ?? '');
    delete entry.text;
  }
  let savedOpen = null;

  function revealLocation() {
    let hash;
    try {
      hash = decodeURIComponent(window.location.hash);
    } catch {
      return;
    }
    for (const { link } of entries) {
      if (hash && link.getAttribute('href') === hash) {
        link.setAttribute('aria-current', 'location');
        for (let branch = link.closest('details'); branch; branch = branch.parentElement.closest('details')) {
          branch.open = true;
        }
      } else {
        link.removeAttribute('aria-current');
      }
    }
  }

  input.addEventListener('input', () => {
    const query = normalize(input.value);
    if (!query) {
      for (const { item } of entries) item.hidden = false;
      savedOpen?.forEach((open, index) => { branches[index].branch.open = open; });
      if (savedOpen) revealLocation();
      savedOpen = null;
      empty.hidden = true;
      return;
    }
    savedOpen ??= branches.map(({ branch }) => branch.open);
    const terms = query.split(/\s+/);
    const visible = new Set();
    for (const { item, title, content } of entries) {
      const titleMatches = terms.every((term) => title.includes(term));
      if (!titleMatches && !terms.every((term) => title.includes(term) || content.includes(term))) continue;
      for (let ancestor = item; ancestor; ancestor = ancestor.parentElement.closest('li')) {
        visible.add(ancestor);
      }
      if (titleMatches) {
        for (const child of item.querySelectorAll('li')) visible.add(child);
      }
    }
    for (const { item } of entries) item.hidden = !visible.has(item);
    for (const { branch } of branches) {
      branch.open = !!branch.querySelector(':scope > ul > li:not([hidden])');
    }
    empty.hidden = visible.size > 0;
    toc.scrollTop = 0;
  });

  input.closest('.docs-search').hidden = false;
  window.addEventListener('hashchange', revealLocation);
  revealLocation();
})();
