// ---------------------------------------------------------------------------
// firefox-to-org.js
//
// Tridactyl content-script command (intended to be bound to <F8>).
//
// Architecture (live-DOM range-bounded walker):
//   1. Read the user's text selection via window.getSelection().
//   2. Filter out collapsed Ranges before the no-selection guard so
//      that a mixed selection proceeds with the non-collapsed Ranges
//      only.
//   3. Sort and merge the surviving Ranges into document order with
//      no overlap or adjacency.
//   4. For each Range, choose a walk root (climbing past inline-
//      emphasis and anchor wrappers that still fully contain the
//      Range so those wrappers survive into org output), run an
//      ancestor visibility precheck up to the document root, and
//      recursively walk the live DOM bounded by the Range.
//   5. Classify each Element's CSS visibility into one of three
//      states:
//        visible      -- recurse and emit tag-specific markup.
//        hidden       -- prune the subtree (returns empty).
//        passthrough  -- display:contents; recurse but suppress the
//                        element's own structural markup since it
//                        has no rendered box of its own.
//      Skip the raw-text-element family unconditionally: script,
//      style, template, iframe, noembed, noframes, noscript.
//      Noscript is in the set because this script only runs with
//      JavaScript enabled, in which case the user-agent stylesheet
//      renders noscript invisible regardless of parse-time
//      scripting state.
//   6. Normalize Text-node whitespace to mirror browser rendering
//      of the parent element's computed white-space property:
//      preserve verbatim under pre / pre-wrap / break-spaces;
//      otherwise collapse internal whitespace runs and decide
//      inline-separator-vs-block-boundary by inspecting the Text
//      node's neighbouring siblings.
//   7. Concatenate per-Range walker outputs, collapse runs of three
//      or more consecutive newlines down to exactly two, then trim.
//   8. Enforce a size guard on the *full* encoded org-protocol URL
//      (scheme prefix plus encoded body), not the raw body alone,
//      because that is what the org-protocol pipeline actually
//      transmits.  Oversized payloads alert the user and abort.
//   9. Build the URL  org-protocol://kill-new?body=<encodeURIComponent(org)>
//      and load it in a hidden iframe.  Firefox sees an external-
//      protocol URL and hands it off via xdg-open -> emacsclient ->
//      our soma--org-protocol-kill-new handler, which calls
//      (kill-new BODY).
//  10. Wrap the orchestrator call in a top-level try/catch so any
//      uncaught failure surfaces as a user-visible alert containing
//      the error's name and message (or a string conversion when the
//      thrown value carries neither).
//
// Selected org-mode mappings produced by the walker:
//   <a href="X">Y</a>            ->  [[X][Y]]    (single-bracket [[X]]
//                                                  when Y is empty or
//                                                  equal to X)
//   <strong>foo</strong>         ->  *foo*       (and <b>)
//   <em>foo</em>                 ->  /foo/       (and <i>)
//   <code>foo</code>             ->  =foo=       (and <tt>, <kbd>)
//   <u>foo</u>                   ->  _foo_
//   <s>foo</s>                   ->  +foo+       (and <strike>, <del>)
//   <img src=X alt=Y>            ->  [[X][Y]]    (alt alone when src
//                                                  is missing -- no
//                                                  malformed [[]] markup)
//   <p>...</p>, <div>...</div>   ->  ...\n\n     (blank-line separator)
//   <h1>...</h1> ... <h6>...</h6>->  * ...       (one to six stars)
//   <li>foo</li>                 ->  - foo\n     (dash bullets for both
//                                                  <ul> and <ol>;
//                                                  numbered <ol>
//                                                  deferred)
//   <pre>...</pre>               ->  #+begin_src ... #+end_src
//   <blockquote>...</blockquote> ->  #+begin_quote ... #+end_quote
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
  // Tag names whose elements are skipped entirely by the walker -- neither
  // the element nor its descendants contribute to the org output.  See the
  // inline comment at the skip site for the rationale.
  const SKIPPED_TAGS = new Set([
    'script', 'style', 'template',
    'noscript', 'noembed', 'noframes', 'iframe',
  ]);

  // Visibility classification for the live-DOM walker.  Returns one of
  // three strings:
  //   'visible'     -- normal rendered box; walker recurses and emits the
  //                    element's tag-specific markup.
  //   'hidden'      -- not rendered; walker prunes this whole subtree.
  //   'passthrough' -- display:contents.  No box of its own, but the
  //                    descendants still render, so the walker recurses
  //                    yet skips the element's own structural markup.
  //
  // We split this out of the walker because (a) all three cases compose
  // from the same getComputedStyle / Element.checkVisibility calls, and
  // (b) the same classification feeds the ancestor visibility precheck
  // run before each Range's descent.
  function classifyElementVisibility(el) {
    const cs = window.getComputedStyle(el);
    // display:contents is checked first under both the primary and the
    // fallback path because checkVisibility() returns true for such
    // elements (they're not "hidden") even though they have no box --
    // the walker needs the third state to recurse without re-wrapping.
    if (cs.display === 'contents') return 'passthrough';

    if (typeof el.checkVisibility === 'function') {
      // Spec-named option keys are used in preference to the historical
      // Firefox aliases (checkOpacity, checkVisibilityCSS) because they
      // are the forward-compatible names.  Opting in to every available
      // signal lets opacity:0 and content-visibility:hidden contribute
      // to the classification, not just display:none / visibility:hidden.
      const visible = el.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      });
      return visible ? 'visible' : 'hidden';
    }

    // Fallback for Firefox builds predating Element.checkVisibility
    // (Firefox 124 and earlier).  This path can't see opacity:0 or
    // content-visibility:hidden; those leak under the fallback, which
    // is acknowledged as acceptable because every modern Firefox build
    // takes the primary path above.
    //
    // display is not inherited, so we have to walk the whole ancestor
    // chain to catch a hidden parent.  visibility *is* inherited, so a
    // single check on the original element captures any ancestor that
    // set visibility:hidden or visibility:collapse (unless a descendant
    // explicitly overrode it back to visible, which is rare and which
    // the inherited-value check correctly respects).
    let anc = el;
    while (anc) {
      if (window.getComputedStyle(anc).display === 'none') return 'hidden';
      anc = anc.parentElement;
    }
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return 'hidden';
    return 'visible';
  }

  // CSS white-space values that mean "render whitespace exactly as it
  // appears in source" (no run-collapsing, no edge-trimming).  Notably
  // excludes 'pre-line', which preserves newlines but still collapses
  // spaces and tabs; modelling that hybrid is out of scope, so pre-line
  // text is treated like white-space:normal below.
  const WHITESPACE_PRESERVING_VALUES = new Set([
    'pre', 'pre-wrap', 'break-spaces',
  ]);

  // True when the parent element fully preserves whitespace -- in which
  // case the text-emission helper passes the raw text slice through
  // unchanged.  A null/undefined parent (a detached Text node) reports
  // false because there is no preserving context to consult.
  function isWhitespacePreservingContext(parent) {
    if (!parent) return false;
    const ws = window.getComputedStyle(parent).whiteSpace;
    return WHITESPACE_PRESERVING_VALUES.has(ws);
  }

  // Inline-emphasis and anchor tags that the walk-root climber treats
  // as preservation-worthy ancestors.  When the user selects only the
  // inner text of one of these (e.g. inside <a><strong>foo</strong></a>),
  // the Range's commonAncestorContainer is the innermost Text node; we
  // climb back out as long as each ancestor still fully contains the
  // Range, so the walker re-emits every wrapper as org markup.
  const INLINE_EMPHASIS_TAGS = new Set([
    'a', 'strong', 'b', 'em', 'i', 'code', 'tt', 'kbd',
    'u', 's', 'strike', 'del',
  ]);

  // Choose the Node the recursive walker starts from for a given Range.
  // The initial candidate is derived from commonAncestorContainer, then
  // climbed past inline-emphasis / anchor ancestors that still fully
  // contain the Range so those wrappers survive into org output.
  function walkRootForRange(range) {
    const cac = range.commonAncestorContainer;
    let candidate;
    if (cac.nodeType === Node.DOCUMENT_NODE) {
      // Selecting at document scope (e.g. via programmatic Selection API
      // over <html>): descend to the document element so the walker sees
      // a normal Element, not the Document host.
      candidate = cac.documentElement;
    } else if (cac.nodeType === Node.TEXT_NODE) {
      // Selection lies inside a single Text node; climb to its parent so
      // the walker's element-case logic has something to dispatch on.
      // Fall back to the Text node itself only if it has no parent
      // (a detached node); the walker's text-node case handles that.
      candidate = cac.parentElement || cac;
    } else {
      candidate = cac;
    }

    // Climb while the immediate parent is an inline-emphasis / anchor
    // element AND still fully contains both Range endpoints.  Once any
    // condition fails we stop -- ascending further would either lose
    // the wrapper semantics we are trying to preserve, or pull in
    // unrelated sibling content outside the user's selection.
    while (
      candidate.parentElement &&
      INLINE_EMPHASIS_TAGS.has(candidate.parentElement.localName) &&
      candidate.parentElement.contains(range.startContainer) &&
      candidate.parentElement.contains(range.endContainer)
    ) {
      candidate = candidate.parentElement;
    }
    return candidate;
  }

  // Defensive guard run before each Range's descent: even after
  // walkRootForRange picks a root inside the user's selection, some
  // ancestor above that root may be hidden (display:none, etc.) -- the
  // user can't normally select inside hidden content, but programmatic
  // Selection-API calls and CSS animations toggling visibility between
  // selection time and F8 time can produce such a Range.  The walker
  // only consults visibility on elements it visits; without this
  // precheck, content nested below a hidden ancestor that does not
  // itself appear in the walk would leak.  Returns true (safe to
  // proceed) when no ancestor up to the document root is 'hidden',
  // false (skip this Range) otherwise.
  function walkRootHasNoHiddenAncestor(walkRoot) {
    let anc = walkRoot.parentElement;
    while (anc) {
      if (classifyElementVisibility(anc) === 'hidden') return false;
      anc = anc.parentElement;
    }
    return true;
  }

  // Sort the Selection's Ranges in document order and merge any pair
  // that overlap or touch.  Firefox normalizes its own multi-Range
  // Selections to be disjoint already, so the merge pass is defensive
  // belt-and-suspenders rather than load-bearing; the sort is genuinely
  // needed only when an exotic caller hands us out-of-order Ranges.
  // Returns a new array; never mutates the input array or any Range
  // in it.  Unmerged Ranges are passed through by reference; merged
  // Ranges are freshly constructed via document.createRange.
  function normalizeRanges(ranges) {
    if (ranges.length === 0) return [];
    const sorted = ranges.slice().sort(
      (a, b) => a.compareBoundaryPoints(Range.START_TO_START, b)
    );

    const out = [];
    let p = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const l = sorted[i];
      // START_TO_END compares p's END to l's START; >= 0 means p ends
      // at or after l begins -- the two are overlapping or adjacent.
      if (p.compareBoundaryPoints(Range.START_TO_END, l) >= 0) {
        // Build the union: start is p's start (already earliest by
        // sort), end is whichever of p / l ends later.  END_TO_END
        // returns negative when p's end precedes l's end.
        const merged = document.createRange();
        merged.setStart(p.startContainer, p.startOffset);
        if (p.compareBoundaryPoints(Range.END_TO_END, l) < 0) {
          merged.setEnd(l.endContainer, l.endOffset);
        } else {
          merged.setEnd(p.endContainer, p.endOffset);
        }
        p = merged;
      } else {
        out.push(p);
        p = l;
      }
    }
    out.push(p);
    return out;
  }

  // Convert an element to its org-mode emission, given the already-
  // accumulated inner string built by the walker.  This helper handles
  // every recognised tag *except* the anchor, which is dispatched to
  // emitAnchor by the walker.  Splitting anchors out keeps emitElement
  // pure (no href-resolution branching) and isolates the URL-handling
  // policy in one place.
  //
  // Unrecognised tags (span, font, custom elements, ...) fall through
  // to the default branch, which returns the inner unchanged -- so the
  // descendants contribute their content without an extra wrapper from
  // an element we don't have a markup rule for.
  function emitElement(el, inner) {
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      // Inline emphasis.  Org uses single-character delimiters around
      // the marked text:  *bold* /italic/ =verbatim= _underline_ +strike+.
      case 'strong': case 'b':              return `*${inner}*`;
      case 'em':     case 'i':              return `/${inner}/`;
      case 'code':   case 'tt': case 'kbd': return `=${inner}=`;
      case 'u':                             return `_${inner}_`;
      case 's':      case 'strike': case 'del': return `+${inner}+`;

      // Line and paragraph structure.  <br> emits just a newline; the
      // inner string is empty since <br> is a void element.  <p>/<div>
      // append two newlines so adjacent blocks become paragraph-separated.
      case 'br':            return '\n';
      case 'p': case 'div': return `${inner}\n\n`;

      // Headings: N stars then a space then the trimmed title then a
      // newline.  We trim inner because org parses headings strictly --
      // leading or trailing whitespace inside the children would push the
      // title away from the leading stars and break heading recognition.
      case 'h1': case 'h2': case 'h3':
      case 'h4': case 'h5': case 'h6':
        return `${'*'.repeat(parseInt(tag[1], 10))} ${inner.trim()}\n`;

      // Lists.  Both <ul> and <ol> get '- ' bullets -- numbered output
      // for <ol> is intentionally deferred (it would require counter
      // state threaded through the walker, and is not part of this
      // refactor).  <li> emits the bullet and trims to avoid leading
      // whitespace in the rendered line.
      case 'li':            return `- ${inner.trim()}\n`;
      case 'ul': case 'ol': return `${inner}\n`;

      // Block code and quotes use the org BEGIN/END directive form so
      // multi-line content survives without per-line markup.
      case 'pre':
        return `#+begin_src\n${inner}\n#+end_src\n`;
      case 'blockquote':
        return `#+begin_quote\n${inner}\n#+end_quote\n`;

      default:
        return inner;
    }
  }

  // Convert an anchor element to its org-mode link emission, given the
  // walker-accumulated inner string.  Three output forms are possible,
  // chosen by the combination of resolved href and trimmed inner text:
  //
  //   no usable href       -> inner unchanged       (just the visible text)
  //   inner empty or =href -> [[URL]]               (org's "bare URL" form)
  //   otherwise            -> [[URL][description]]  (standard org link)
  //
  // Href resolution: the raw href attribute is consulted first; missing
  // or empty-after-trim means "no usable href" and we emit the inner as
  // plain text rather than producing an unhelpful [[][text]] artifact.
  // When a usable raw href is present we read the element's .href DOM
  // property so relative URLs ("#section", "/path") become absolute,
  // matching what Firefox's "Copy Link Location" produces.
  //
  // No scheme filtering: every non-empty resolved href is emitted as-is
  // (http/https, mailto, fragment-only, javascript, data, ...).  This
  // preserves the pre-refactor behaviour; an opt-in filter for active
  // schemes is deferred as a future enhancement.
  function emitAnchor(el, inner) {
    const rawHref = el.getAttribute('href');
    const href = (rawHref && rawHref.trim() !== '') ? el.href : '';
    if (!href) return inner;
    const text = inner.trim();
    if (!text || text === href) return `[[${href}]]`;
    return `[[${href}][${text}]]`;
  }

  // Convert a void element to its org-mode emission.  At present only
  // <img> goes through this path; other voids (<br>, <hr>, ...) either
  // appear in emitElement's switch or have nothing meaningful to emit.
  //
  // src resolution parallels emitAnchor's href resolution: consult the
  // raw src attribute first, treat missing or empty-after-trim as "no
  // usable src", and otherwise read the element's .src DOM property so
  // relative URLs become absolute.
  //
  // Behaviour change from pre-refactor (intentional, see REQ-00450):
  // when the raw src is missing or empty we no longer emit malformed
  // [[]] or [[][alt]] org markup.  Instead we emit the alt text alone
  // (or the empty string when alt is also empty), which round-trips
  // cleanly through org parsing.
  function emitVoidElement(el) {
    const tag = el.tagName.toLowerCase();
    if (tag !== 'img') return '';
    const rawSrc = el.getAttribute('src');
    const src = (rawSrc && rawSrc.trim() !== '') ? el.src : '';
    const alt = el.getAttribute('alt') || '';
    if (!src) return alt;
    if (!alt) return `[[${src}]]`;
    return `[[${src}][${alt}]]`;
  }

  // Tags that the emitText Case 2 sibling check treats as inline-content
  // elements (i.e. rendering inline under user-agent default styles).
  // Hardcoded rather than computed from getComputedStyle because
  // consulting computed style on every sibling Element would force
  // synchronous layout flushes that would dominate runtime on large
  // selections.  Acknowledged limitation: a custom element whose CSS
  // sets display:inline at runtime is misclassified as block by this
  // rule -- accepted as out-of-scope for this refactor.
  const INLINE_CONTENT_TAGS = new Set([
    'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'dfn',
    'del', 'em', 'font', 'i', 'img', 'ins', 'kbd', 'label', 'mark', 'q',
    'ruby', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub',
    'sup', 'time', 'tt', 'u', 'var', 'wbr',
  ]);

  // Scan siblings of a Text node in one direction (previousSibling or
  // nextSibling) looking for the first sibling with rendering effect.
  // Ignorable siblings (whitespace-only Text nodes, comments, processing
  // instructions) are skipped past, mirroring how the browser collapses
  // them when deciding whether inline-separator whitespace becomes a
  // visible space.  Returns true when the first rendering-relevant
  // sibling is a Text node with non-whitespace content OR an Element in
  // INLINE_CONTENT_TAGS; false when it's a non-inline (block-ish)
  // Element OR when no rendering-relevant sibling exists at all (the
  // Text node sits at the edge of its parent's children in that
  // direction).
  function hasInlineRenderingNeighbor(textNode, direction) {
    let n = textNode[direction];
    while (n) {
      if (n.nodeType === Node.TEXT_NODE) {
        if (n.nodeValue && /\S/.test(n.nodeValue)) return true;
      } else if (n.nodeType === Node.ELEMENT_NODE) {
        return INLINE_CONTENT_TAGS.has(n.tagName.toLowerCase());
      }
      n = n[direction];
    }
    return false;
  }

  // Convert a Text node bounded by a Range to its org emission.  Runs
  // in two phases: slice the Text node's nodeValue down to the portion
  // covered by the Range, then normalize that slice the way the browser
  // would render it under the parent element's white-space property.
  //
  // Slicing uses identity comparison against the Range's startContainer
  // and endContainer so a Range that begins or ends mid-Text-node still
  // slices at the right offsets.  For Text nodes that are neither
  // boundary, Range.intersectsNode tells us whether the whole nodeValue
  // is in (return all) or out (return empty).
  //
  // Whitespace normalization mirrors browser rendering of CSS
  // white-space:normal: inline-separator whitespace collapses to a
  // single visible space, block-boundary whitespace is dropped, and
  // internal whitespace runs collapse.  This prevents both the
  // join-words regression (where dropped whitespace merged adjacent
  // words) and the source-indentation leak (where tabs/newlines from
  // HTML formatting bled into the org output).
  function emitText(textNode, range) {
    let raw;
    const startIsNode = range.startContainer === textNode;
    const endIsNode = range.endContainer === textNode;
    if (startIsNode && endIsNode) {
      raw = textNode.nodeValue.slice(range.startOffset, range.endOffset);
    } else if (startIsNode) {
      raw = textNode.nodeValue.slice(range.startOffset);
    } else if (endIsNode) {
      raw = textNode.nodeValue.slice(0, range.endOffset);
    } else {
      raw = range.intersectsNode(textNode) ? textNode.nodeValue : '';
    }

    const parent = textNode.parentElement;
    if (isWhitespacePreservingContext(parent)) return raw;

    // Case 4a: empty slice (Text node outside the Range, or a zero-width
    // boundary slice).  Pass through unchanged so it contributes nothing.
    if (raw.length === 0) return raw;

    // Case 2: slice is entirely whitespace (and non-empty by the check
    // above).  Decide between word-separator space and block-boundary
    // drop by inspecting the neighbouring siblings.
    if (/^\s+$/.test(raw)) {
      if (hasInlineRenderingNeighbor(textNode, 'previousSibling') &&
          hasInlineRenderingNeighbor(textNode, 'nextSibling')) {
        return ' ';
      }
      return '';
    }

    // Case 3: slice contains both whitespace and non-whitespace.
    // Replacing every maximal whitespace run with a single space both
    // collapses internal runs and naturally yields a single leading or
    // trailing space whenever the original began or ended with one.
    if (/\s/.test(raw)) return raw.replace(/\s+/g, ' ');

    // Case 4b: slice contains no whitespace at all -- pass through.
    return raw;
  }

  // The central recursive walker.  Takes a Node (the current walk
  // root or a descendant reached by recursion) and the Range that
  // defines the bounds of the user's selection.  Returns the
  // org-mode string emission for the Node bounded by the Range.
  //
  // Invariant: only Text nodes emit characters.  Element nodes
  // contribute structural markup (tag-specific wrappers) but never
  // originate text; every character in the output traces back to
  // a Text node's nodeValue.  Non-Text non-Element nodes (comments,
  // processing instructions) emit nothing.
  //
  // Element-case prune checks fire in order, each short-circuiting
  // the subtree to the empty string:
  //   1. Range.intersectsNode false  -- the Element lies wholly
  //      outside the Range, so neither it nor its descendants
  //      contribute.
  //   2. SKIPPED_TAGS membership     -- raw-text-element parsing
  //      (script, style, ...) means the descendants are HTML
  //      source as text and must not be reinterpreted.  template
  //      is folded in here as a defensive no-op: its real content
  //      lives in .content (a DocumentFragment) invisible to
  //      childNodes traversal regardless.
  //   3. Visibility 'hidden'         -- the element is not
  //      rendered, so its descendants do not contribute to what
  //      the user sees.
  function walk(node, range) {
    // Precondition.  The walker is the recursion engine; passing
    // either argument as null/undefined would silently corrupt
    // later emissions, so we fail loudly here.  The top-level
    // error handler (Phase 500) catches and surfaces the message.
    if (node === null || node === undefined) {
      throw new Error('walk: node argument is ' +
        (node === null ? 'null' : 'undefined'));
    }
    if (range === null || range === undefined) {
      throw new Error('walk: range argument is ' +
        (range === null ? 'null' : 'undefined'));
    }

    if (node.nodeType === Node.TEXT_NODE) {
      return emitText(node, range);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      // Comments, processing instructions, and other oddities
      // encountered during recursion: structurally invisible.
      return '';
    }

    // Prune check 1: element wholly outside the Range.
    if (!range.intersectsNode(node)) return '';

    // Prune check 2: raw-text-element / template skip.
    const tag = node.tagName.toLowerCase();
    if (SKIPPED_TAGS.has(tag)) return '';

    // Prune check 3: visibility 'hidden' subtree.
    const visibility = classifyElementVisibility(node);
    if (visibility === 'hidden') return '';

    // img is a void element handled by emitVoidElement without
    // recursion (it has no childNodes worth iterating).  An img
    // with display:contents has no rendered box and no descendants
    // to traverse, so the passthrough branch defensively emits the
    // empty string -- an unusual authoring choice that produces no
    // visible image regardless.
    if (tag === 'img') {
      return visibility === 'visible' ? emitVoidElement(node) : '';
    }

    // Accumulate inner by recursing into childNodes in document
    // order.  emitText handles per-node Range slicing, so we don't
    // need to short-circuit any text node here.
    let inner = '';
    for (const child of node.childNodes) {
      inner += walk(child, range);
    }

    // Visibility 'passthrough' (display:contents): the element has
    // no rendered box of its own, so descendants render but the
    // element's tag-specific markup is suppressed.
    if (visibility === 'passthrough') return inner;

    // Visibility 'visible' at this point.  Anchor goes to
    // emitAnchor (which handles href resolution and link form
    // selection); every other recognised tag goes to emitElement,
    // which falls through to inner-unchanged for unrecognised tags.
    if (tag === 'a') return emitAnchor(node, inner);
    return emitElement(node, inner);
  }

  // Maximum length, in bytes, of the fully-encoded org-protocol URL
  // that the converter is willing to hand to Firefox.  The threshold
  // is measured on the *encoded* URL (scheme prefix plus percent-
  // encoded body), not the raw org body, because that is what the
  // org-protocol pipeline actually transmits.  118350 bytes is the
  // empirically-determined ceiling: bisecting selections on the
  // English-Wikipedia United-States article surfaced an arrived-
  // intact success at exactly 118350 bytes and a silent-failure
  // floor at 132283 bytes.  The actual cap appears to live in
  // Firefox's external-protocol URL handoff, not at the OS or
  // emacsclient layer.
  const MAX_ORG_PROTOCOL_URL_BYTES = 118350;

  // Top-level orchestrator.  Reads the live selection, applies the
  // no-selection and collapsed-range guards, normalizes the Ranges,
  // walks each through the recursive walker, concatenates the
  // per-Range outputs, post-processes whitespace, enforces the
  // encoded-URL size guard, and finally transports the result via
  // the org-protocol hidden-iframe pattern.
  //
  // This is the only function called from the IIFE entry point;
  // every other function in the file is reached transitively from
  // here.  Errors propagate to the top-level try/catch (added in a
  // later commit) so the user sees an alert rather than silence.
  function convertSelectionToOrg() {
    // Selection-acquisition guard.  A missing Selection (rare; can
    // happen when focus has just left a contenteditable) or one
    // with no Ranges at all bails out before we dereference
    // anything.  The alert identifies the script so the user knows
    // which keybinding produced the message.
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      alert('firefox-to-org: nothing selected');
      return;
    }

    // Collect the Selection's Ranges with a counting loop (the
    // Selection interface is not iterable) and drop any that are
    // collapsed (zero-width caret).  A mixed selection containing
    // both collapsed and non-collapsed Ranges proceeds with the
    // non-collapsed ones only -- collapsed Ranges contribute no
    // text and would only complicate the merge pass.
    const ranges = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const r = sel.getRangeAt(i);
      if (!r.collapsed) ranges.push(r);
    }
    if (ranges.length === 0) {
      alert('firefox-to-org: nothing selected');
      return;
    }

    // Normalize: sort the surviving Ranges in document order and
    // merge any pair that overlap or touch.  Then walk each Range
    // from its chosen root, after the ancestor-visibility precheck
    // filters out Ranges whose walk root sits below a hidden
    // ancestor (a defensive guard against programmatic-Selection
    // calls or mid-animation visibility toggles).  Per-Range
    // outputs are concatenated with no inserted separator; any
    // needed spacing already lives inside each walker emission.
    const normalized = normalizeRanges(ranges);
    let body = '';
    for (const range of normalized) {
      const root = walkRootForRange(range);
      if (!walkRootHasNoHiddenAncestor(root)) continue;
      body += walk(root, range);
    }

    // Post-processing mirrors the pre-rewrite behaviour: a chain
    // of p/div emissions tends to accumulate three or more
    // consecutive newlines, which we collapse back down to exactly
    // two (the inter-paragraph separator).  Then trim leading and
    // trailing whitespace so the kill-ring entry starts and ends
    // cleanly.
    body = body.replace(/\n{3,}/g, '\n\n').trim();

    // URL construction and size guard.  The literal scheme/action
    // prefix 'org-protocol://kill-new?body=' is 29 bytes; the
    // percent-encoded body is concatenated to it.  We compare the
    // *full* encoded URL length against the threshold because that
    // is what Firefox actually hands to the protocol handler, and
    // the body-only length under-counts by the prefix and by the
    // expansion factor that encodeURIComponent applies to UTF-8
    // multibyte sequences and special characters.
    const url = 'org-protocol://kill-new?body=' + encodeURIComponent(body);
    if (url.length > MAX_ORG_PROTOCOL_URL_BYTES) {
      alert(
        'firefox-to-org: selection too large for org-protocol ' +
        '(encoded URL ' + url.length + ' bytes exceeds the ' +
        MAX_ORG_PROTOCOL_URL_BYTES + '-byte limit).  ' +
        'Try selecting less.'
      );
      return;
    }

    // Hidden-iframe transport.  Setting iframe.src to an external-
    // protocol URL triggers Firefox's external-protocol handler
    // dispatch (or its silent delegation when configured) without
    // disturbing the visible page.  The 1500-millisecond removal
    // delay is the existing empirically-derived window in which
    // the protocol handler reliably completes its dispatch; the
    // timeout fires independently of the surrounding control flow.
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.src = url;
    document.body.appendChild(iframe);
    setTimeout(() => iframe.remove(), 1500);
  }

  // IIFE entry point.  Every code path through this script reaches
  // the page-visible side effects (alert or iframe transport) via
  // the orchestrator above.  The call site is wrapped in a top-
  // level try/catch so that an uncaught failure inside the
  // orchestrator -- a malformed Range, a missing API on an exotic
  // browser, a logic error inside the recursive walker -- surfaces
  // as a user-visible alert rather than as silent console output
  // the user is unlikely to notice.  The success path returns
  // synchronously after document.body.appendChild; the 1500 ms
  // iframe-removal setTimeout fires independently of this
  // try/catch lifetime and is not affected by it.
  try {
    convertSelectionToOrg();
  } catch (err) {
    // Use err.name and err.message when present so the diagnostic
    // is identifiable (e.g. 'TypeError: undefined is not ...');
    // fall back to a string conversion for non-Error throws (a
    // bare string, number, or DOM exception that lacks both).
    const detail = (err && (err.name || err.message))
      ? ((err.name || 'Error') + ': ' + (err.message || '(no message)'))
      : String(err);
    alert('firefox-to-org: ' + detail);
  }
})();
