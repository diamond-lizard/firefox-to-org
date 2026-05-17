// ---------------------------------------------------------------------------
// firefox-to-org.js
//
// Tridactyl content-script command (intended to be bound to <F8>).
//
// Flow:
//   1. Read the user's text selection on the current page as HTML.
//   2. Walk that DOM fragment, converting nodes to org-mode markup
//      (e.g. <a href="X">Y</a>  ->  [[X][Y]],  <strong>foo</strong>  ->  *foo*).
//   3. Build the URL  org-protocol://kill-new?body=<encodeURIComponent(org)>
//      and load it in a hidden iframe.  Firefox sees an external-protocol URL
//      and hands it off via xdg-open -> emacsclient -> our soma--org-protocol-kill-new
//      handler, which calls (kill-new BODY).
//
// Why an iframe rather than window.location.href?
//   Setting window.location.href would attempt to navigate the *current page*
//   to org-protocol://...  Firefox does the right thing today, but a hidden
//   iframe is silent and side-effect-free: the visible page never changes.
//
// Why a content-script context (Tridactyl `:js`, the default) and not :jsb?
//   :jsb runs in the background extension context, which has no page DOM and
//   therefore no window.getSelection().  We need the page DOM, so we use :js.
// ---------------------------------------------------------------------------

(function () {
  // Tag names whose elements are skipped entirely by nodeToOrg -- neither
  // the element nor its descendants contribute to the org output.  See the
  // inline comment at the skip site for the rationale.
  const SKIPPED_TAGS = new Set([
    'script', 'style', 'template',
    'noscript', 'noembed', 'noframes', 'iframe',
  ]);

  // Recursively convert a DOM subtree to an org-mode markup string.
  // We walk children in document order and emit org markup based on the tag
  // name, recursing into element children to render their content first.
  function nodeToOrg(node) {
    let out = '';

    for (const child of node.childNodes) {
      // Plain text nodes pass through verbatim - no escaping, because org
      // treats most punctuation literally and over-escaping would clutter
      // copied prose.  (Edge case: literal '*', '/', '=', '_' inside text
      // could be re-interpreted by org as emphasis.  Acceptable for now.)
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue;
        continue;
      }
      // Skip comments, processing instructions, etc.
      if (child.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = child.tagName.toLowerCase();
      // Skip elements whose children are HTML source as raw text per the
      // HTML5 raw-text-element parsing rule: <script>, <style>, <noscript>
      // (when scripting was enabled at parse time), <iframe>, <noembed>,
      // <noframes>.  Also skip <template>, whose real content lives in
      // .content (a DocumentFragment) and is invisible to childNodes
      // traversal -- so this is a defensive no-op.  Without this skip,
      // pages like Wikipedia's <noscript> tracking-pixel wrappers would
      // leak their literal source string (e.g. <img src=... &amp; ...>)
      // verbatim into the org output.
      if (SKIPPED_TAGS.has(tag)) continue;
      const inner = nodeToOrg(child);

      switch (tag) {
        case 'a': {
          // The whole point of this exercise: turn <a> into an org link.
          // Use the resolved .href property (not getAttribute('href')) so
          // relative URLs like "#section" or "/path" become absolute,
          // matching what Firefox's "Copy Link Location" produces.  An <a>
          // with no href attribute has .href === ""; an <a href=""> resolves
          // to the document URL, which is rarely what the user wants, so we
          // treat empty-string hrefs the same as missing.
          const rawHref = child.getAttribute('href');
          const href = (rawHref && rawHref.trim() !== '') ? child.href : '';
          const text = inner.trim();
          if (!href) {
            // Anchor with no href - just emit its text.
            out += text;
          } else if (!text || text === href) {
            // Bare URL or where the visible text equals the href - use the
            // single-bracket form  [[URL]]  (org renders it as a clickable URL).
            out += `[[${href}]]`;
          } else {
            // Standard "URL with description" link.
            out += `[[${href}][${text}]]`;
          }
          break;
        }

        // Inline emphasis.  Org uses single-character delimiters around the
        // marked text:  *bold*  /italic/  =verbatim=  _underline_  +strike+.
        case 'strong': case 'b':              out += `*${inner}*`; break;
        case 'em':     case 'i':              out += `/${inner}/`; break;
        case 'code':   case 'tt': case 'kbd': out += `=${inner}=`; break;
        case 'u':                             out += `_${inner}_`; break;
        case 's':      case 'strike': case 'del': out += `+${inner}+`; break;

        // Line and paragraph structure.
        case 'br':                          out += '\n'; break;
        case 'p': case 'div':               out += `${inner}\n\n`; break;

        // Headings: <hN> -> N stars.  We trim() inner so leading/trailing
        // whitespace inside heading children doesn't push the title away
        // from the leading stars (org parses headings strictly).
        case 'h1': case 'h2': case 'h3':
        case 'h4': case 'h5': case 'h6':
          out += `${'*'.repeat(parseInt(tag[1], 10))} ${inner.trim()}\n`;
          break;

        // Lists.  We treat <ul> and <ol> identically (just '- ' bullets).
        // A future improvement would emit '1.' / '2.' for <ol>.
        case 'li':            out += `- ${inner.trim()}\n`; break;
        case 'ul': case 'ol': out += `${inner}\n`; break;

        // Block elements.
        case 'pre':
          out += `#+begin_src\n${inner}\n#+end_src\n`; break;
        case 'blockquote':
          out += `#+begin_quote\n${inner}\n#+end_quote\n`; break;

        // Images become org "links" too; alt text becomes the description.
        case 'img': {
          // Use the resolved .src property (not getAttribute('src')) so
          // relative URLs become absolute, matching what Firefox's "Copy
          // Image Address" produces.  Same empty-src rationale as for <a>.
          const rawSrc = child.getAttribute('src');
          const src = (rawSrc && rawSrc.trim() !== '') ? child.src : '';
          const alt = child.getAttribute('alt') || '';
          out += alt ? `[[${src}][${alt}]]` : `[[${src}]]`;
          break;
        }

        // Anything we don't have a special rule for: just include its inner
        // content unchanged.  Covers <span>, <font>, custom elements, etc.
        default:
          out += inner;
      }
    }

    return out;
  }

  // Grab the live selection.  isCollapsed is true when the caret is in the
  // page but no text is highlighted; rangeCount can be 0 in some edge cases
  // (focus inside a contenteditable that lost focus, etc.).
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    console.warn('firefox-to-org: nothing selected');
    return;
  }

  // cloneContents() returns a DocumentFragment containing the selected DOM
  // with formatting tags intact -- *except* when the range is wholly inside
  // a formatting/link element rather than crossing its boundary, in which
  // case cloneContents() returns the descendants of that element without
  // the wrapper.  This happens routinely in Firefox when the user click-
  // drag-selects the entire visible text of an inline element that is the
  // sole child of its block parent, e.g. <li><a>text</a></li>; click-drag
  // inside flow text instead lands the range end at offset 0 of the next
  // text-node sibling, which crosses the </a> and preserves the wrapper.
  //
  // To restore the lost semantics, walk up from the start container and
  // re-clone any convertible inline ancestor that fully contains the range
  // (i.e., contains the end container too).  Wrap the cloned fragment in
  // those ancestors, innermost-first.

  // Inline tags our org-mode converter knows how to render.  Void elements
  // (<br>, <img>) and block elements (<p>, <li>, <pre>, ...) are excluded:
  // voids can't wrap children, and block elements aren't lost by the
  // cloneContents() behavior we're working around.
  const INLINE_TAGS = new Set([
    'a', 'strong', 'b', 'em', 'i', 'code', 'tt', 'kbd',
    'u', 's', 'strike', 'del',
  ]);

  function cloneRangePreservingInlineAncestors(r) {
    const frag = r.cloneContents();
    // Start the walk at the nearest element ancestor of the range's start.
    let el = r.startContainer;
    if (el.nodeType !== Node.ELEMENT_NODE) el = el.parentElement;
    const wrappers = [];
    while (el) {
      // An element fully contains the range iff it contains the end
      // container (it always contains the start, since we walked up from
      // there).  Element.contains(x) is reflexive, so this also handles
      // the case where endContainer === el.
      if (el.contains(r.endContainer) && INLINE_TAGS.has(el.localName)) {
        wrappers.push(el);
      }
      el = el.parentElement;
    }
    if (wrappers.length === 0) return frag;
    // Wrap innermost-first.  cloneNode(false) copies the element's
    // attributes (href, title, target, ...) without its children, and the
    // clone keeps its ownerDocument so HTMLAnchorElement.href resolves
    // against the page's base URL even while the wrapper is detached.
    let inner = frag;
    for (const original of wrappers) {
      const wrapper = original.cloneNode(false);
      wrapper.appendChild(inner);
      inner = wrapper;
    }
    return inner;
  }

  const container = document.createElement('div');
  for (let i = 0; i < sel.rangeCount; i++) {
    container.appendChild(cloneRangePreservingInlineAncestors(sel.getRangeAt(i)));
  }

  // Convert and tidy: collapse runs of >2 blank lines (which our naive
  // <p>/<div> rule tends to produce) and trim leading/trailing whitespace.
  const org = nodeToOrg(container).replace(/\n{3,}/g, '\n\n').trim();

  // Hand the URL to Firefox.  encodeURIComponent percent-escapes everything
  // that isn't safe in a URL component, including UTF-8 multibyte sequences;
  // org-protocol on the Emacs side will decode it again with org-link-decode.
  const url = 'org-protocol://kill-new?body=' + encodeURIComponent(org);

  // Hidden iframe trick: setting iframe.src to an external-protocol URL
  // triggers Firefox's external-protocol handler dialog (or the silent
  // delegation, if you've configured warn-external=false later) without
  // disturbing the page the user is reading.
  const f = document.createElement('iframe');
  f.style.display = 'none';
  f.src = url;
  document.body.appendChild(f);
  // Let Firefox finish opening the external app, then clean up the iframe.
  setTimeout(() => f.remove(), 1500);
})();
