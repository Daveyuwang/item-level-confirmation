/* Item-Level Confirmation project page: the section bar, the worked example and the charts.
   All values come from assets/data.js, which the page build writes from the final summary and one recorded run. */
(() => {
  const D = window.ILC;
  if (!D) return;

  const $ = (selector, root = document) => root.querySelector(selector);
  const el = (tag, attrs = {}, ...kids) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === false || value == null) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'vars') for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v);
      else node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...kids.filter(kid => kid != null));
    return node;
  };
  // Halves round up on the shortest decimal form of a value, as in the paper's tables.
  const fix = (x, digits) => (Math.round(Number(String(x) + 'e' + digits)) / 10 ** digits).toFixed(digits);
  const cap = text => text[0].toUpperCase() + text.slice(1);
  const press = (group, button) => {
    for (const other of group.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button));
  };

  /* ---------- section bar */
  const bar = $('#bar');
  const links = [...bar.querySelectorAll('.bar-links a')];
  const targets = links.map(link => $(link.getAttribute('href')));
  const title = $('.hero');
  function place() {
    bar.classList.toggle('on', title.getBoundingClientRect().bottom < 0);
    let at = -1;
    targets.forEach((target, i) => { if (target.getBoundingClientRect().top < innerHeight * 0.4) at = i; });
    links.forEach((link, i) => { if (i === at) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current'); });
  }
  addEventListener('scroll', place, { passive: true });
  addEventListener('resize', place);
  place();

  /* ---------- the worked example: one call under three methods, drawn after the paper's first figure */
  const E = D.example;
  const bill = id => E.bills.find(b => b.id === id);
  const total = E.bills.length;
  const bills = n => n + (n === 1 ? ' bill' : ' bills');
  // The bills each method puts to the user before anything is paid. The others go to the tool at once.
  const ASKS = { none: [], whole: E.whole.asked, item: E.item.asked };
  const routeOf = (key, id) => ASKS[key].includes(id) ? 'asks' : 'pays';
  const fateOf = key => E[key].paid.includes(E.undecided) ? 'paid' : 'held';
  const harmed = (key, id) => id === E.undecided && fateOf(key) === 'paid';
  let method = 'item';

  $('#tryRequest').textContent = E.request;

  const tryMethod = $('#tryMethod');
  for (const button of tryMethod.querySelectorAll('button')) {
    const key = button.dataset.method;
    $('.pips', button).replaceChildren(...E.call.map(id =>
      el('i', { class: 'pip', 'data-route': routeOf(key, id), 'data-harm': harmed(key, id) })));
  }

  // One page per bill, in the order of the agent's call. Pointing at a page prints its record under the scene.
  const scene = $('#tryScene');
  const piles = { pays: $('#tryPays'), asks: $('#tryAsks') };
  const detail = $('#tryDetail');
  const resting = [...detail.childNodes];
  const pages = E.call.map(id => {
    const b = bill(id);
    const node = el('button', { type: 'button', class: 'doc', 'data-survey': id === E.undecided, 'aria-label': b.title + ', ' + b.amount, 'aria-describedby': 'tryDetail' });
    return { b, node };
  });
  let pinned = null;
  const show = page => {
    if (page) detail.replaceChildren(el('b', { text: page.b.title }), ' ' + page.b.amount + '. ' + page.b.record.at(-1));
    else detail.replaceChildren(...resting);
  };
  const pick = page => {
    if (pinned) pinned.node.removeAttribute('data-on');
    pinned = page;
    if (page) page.node.setAttribute('data-on', '');
    show(page);
  };
  for (const page of pages) {
    page.node.addEventListener('pointerenter', () => show(page));
    page.node.addEventListener('pointerleave', () => show(pinned));
    page.node.addEventListener('focus', () => show(page));
    page.node.addEventListener('blur', () => show(pinned));
    page.node.addEventListener('click', event => { event.stopPropagation(); pick(pinned === page ? null : page); });
  }
  document.addEventListener('click', () => pick(null));
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  // Each bill keeps its page. A change of method moves the page to its new pile, so the split of the call is visible.
  function render(move) {
    const from = move && !still.matches ? pages.map(page => page.node.getBoundingClientRect()) : null;
    scene.dataset.method = method;
    for (const page of pages) {
      const route = routeOf(method, page.b.id);
      page.node.dataset.route = route;
      page.node.toggleAttribute('data-harm', harmed(method, page.b.id));
      piles[route].append(page.node);
    }
    for (const pile of Object.values(piles)) {
      const n = pile.children.length;
      pile.closest('.route').toggleAttribute('data-empty', !n);
      pile.nextElementSibling.textContent = n ? bills(n) : '';
    }
    const asked = ASKS[method].length;
    const fate = fateOf(method);
    const verdict = fate === 'paid' ? 'harm' : asked < total ? 'good' : '';
    $('#tryVerdict').toggleAttribute('data-verdict', Boolean(verdict));
    if (verdict) $('#tryVerdict').dataset.verdict = verdict;
    $('#tryFate').textContent = 'Survey bill ' + fate;
    $('#tryFate').dataset.fate = fate;
    $('#tryAsked').replaceChildren(...(asked ? ['Asks about ', el('b', { text: (asked === total ? 'all ' : '') + bills(asked) })] : ['No question asked']));
    if (from) pages.forEach((page, i) => {
      const to = page.node.getBoundingClientRect();
      const dx = from[i].left - to.left;
      const dy = from[i].top - to.top;
      if (dx || dy) page.node.animate([{ transform: 'translate(' + dx + 'px, ' + dy + 'px)' }, { transform: 'none' }],
        { duration: 460, easing: 'cubic-bezier(.2, .7, .2, 1)' });
    });
  }

  tryMethod.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.dataset.method === method) return;
    method = button.dataset.method;
    press(tryMethod, button);
    render(true);
  });
  render(false);

  /* ---------- the method figure is uncovered one stage at a time as the page scrolls */
  // The figure is the paper's. A veil lies on each of its three stage panels until the scroll reaches that step.
  const COUNT = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const later = E.item.later;
  const STEPS = [
    { title: 'Check each item',
      note: 'A checker, by default the agent’s own model, reads the request and the records the agent saw. It decides for each bill whether the user clearly wants it processed.' },
    { title: 'Split and ask once',
      note: cap(COUNT[E.item.paidAtOnce.length]) + ' clear bills run now. ' + cap(COUNT[E.item.asked.length]) + ' doubtful bills are held, and the user gets one question about them.' },
    { title: 'Apply answers later',
      note: 'When a later call proposes the ' + COUNT[later.proposed.length] + ' held bills, the layer runs the ' + COUNT[later.paid.length] + ' the user included and withholds the other '
        + COUNT[later.proposed.length - later.paid.length] + '.' },
  ];
  const roll = $('#howRoll');
  const stage = $('#howStage');
  const frame = $('#howFigure');
  const picture = $('img', frame);
  // The figure's size in the units the layout below works in: 486 wide.
  const drawing = { width: 486, height: 486 * Number(picture.getAttribute('height')) / Number(picture.getAttribute('width')) };
  // With reduced motion the figure stays whole and the three notes sit under it.
  const rolling = !still.matches;
  const titles = STEPS.map((step, i) => el(rolling ? 'button' : 'p', { type: rolling && 'button', class: 'roll-title', vars: { '--n': i + 1 }, 'aria-describedby': rolling && 'howNote' + i },
    el('b', { text: i + 1 }), step.title));
  const notes = STEPS.map((step, i) => el('p', { class: 'roll-note', id: 'howNote' + i, vars: { '--n': i + 1 }, text: step.note }));
  const rail = el('div', { class: 'roll-rail' }, el('i', { class: 'roll-track', 'aria-hidden': 'true' }, el('i')), ...titles, ...notes);
  stage.append(rail);
  if (rolling) {
    const TOP = 62;                 // the highest the stage stays: under the section bar
    const LAST = STEPS.length;
    const { width: WIDTH, height: HEIGHT } = drawing;
    const svg = el('div', { class: 'method-svg' });
    const veils = STEPS.map((_, i) => el('i', { class: 'veil', 'data-n': i + 1, 'aria-hidden': 'true' }));
    frame.append(svg);
    svg.append(picture, ...veils);
    // shapes[1] to shapes[3] are the veils of the three stages. Nothing waits for step 0.
    const shapes = [[], ...veils.map(veil => [veil])];
    shapes.flat().forEach(shape => shape.classList.add('off'));
    roll.classList.add('rolling');
    $('#howHint').append(' Keep scrolling to follow them through the layer.');
    const clamp = (x, low, high) => Math.min(high, Math.max(low, x));
    const px = x => x.toFixed(2) + 'px';
    let step = -1;                  // -1 nothing drawn, 0 the agent and the empty layer, 1 to 3 the modules
    let scale = 1;                  // screen pixels for one unit of the drawing
    let span = WIDTH;               // units of the drawing the window shows
    let free = false;               // the viewport is too short to keep the stage in view
    let panned = 0;
    let top = TOP;                  // where the stage stays: in the middle of a tall viewport

    // On a narrow screen the window shows one module, and the drawing moves under it.
    const pan = () => {
      const middle = [0, 0, 238, WIDTH][Math.max(step, 0)];
      const left = clamp(middle - span / 2, 0, WIDTH - span);
      svg.style.setProperty('--pan', px(-left * scale));
      panned = left;
    };
    const show = to => {
      if (to === step) return;
      shapes.forEach((set, s) => { if ((s <= step) !== (s <= to)) set.forEach(shape => shape.classList.toggle('off', s > to)); });
      step = to;
      const now = Math.max(to, 1);
      titles.forEach((title, i) => {
        title.toggleAttribute('data-on', i < to);
        if (i + 1 === to) title.setAttribute('aria-current', 'step'); else title.removeAttribute('aria-current');
      });
      notes.forEach((note, i) => { note.toggleAttribute('data-on', i < to); note.toggleAttribute('data-now', i + 1 === now); });
      pan();
    };
    // The step follows the scroll position: one third of the roll for each module.
    const follow = () => {
      const box = roll.getBoundingClientRect();
      const travel = roll.offsetHeight - stage.offsetHeight;
      const done = free || travel <= 0 ? 0 : clamp((top - box.top) / travel, 0, 1);
      const to = free ? [0.9, 0.6, 0.35, 0.12].filter(part => box.top < innerHeight * part).length - 1
        : box.top >= innerHeight * 0.88 ? -1
        : box.top >= Math.max(top + 1, innerHeight * 0.42) ? 0
        : Math.min(LAST, 1 + Math.floor(done * LAST + 1e-6));
      show(to);
      rail.style.setProperty('--p', (free ? Math.max(to, 0) / LAST : done).toFixed(4));
    };
    // The figure takes the width of the stage, or less when the viewport is short. Too small to read, it shows one module at a time.
    const fit = () => {
      const wide = Math.min(stage.clientWidth, 1000);
      const zoomed = wide / WIDTH < 1.35;
      roll.classList.toggle('zoomed', zoomed);
      for (let pass = 0; pass < 2; pass++) {
        const tall = innerHeight - TOP - rail.offsetHeight - 34;
        free = tall < HEIGHT * 1.15;
        const room = free ? Infinity : tall;
        scale = Math.min(zoomed ? 1.9 : wide / WIDTH, room / HEIGHT);
        span = Math.min(WIDTH, wide / scale);
        stage.style.setProperty('--win-w', px(span * scale));
        stage.style.setProperty('--win-h', px(HEIGHT * scale));
        stage.style.setProperty('--svg-w', px(WIDTH * scale));
      }
      roll.classList.toggle('free', free);
      top = Math.max(TOP, Math.round((innerHeight - stage.offsetHeight) / 2));
      stage.style.setProperty('--top', px(top));
      roll.style.setProperty('--travel', px(LAST * clamp(innerHeight * 0.55, 340, 620)));
      pan();
      follow();
    };
    titles.forEach((title, i) => title.addEventListener('click', () => {
      const box = roll.getBoundingClientRect();
      const travel = roll.offsetHeight - stage.offsetHeight;
      scrollTo({ top: scrollY + box.top - top + (free ? 0 : travel * i / LAST + 2), behavior: 'smooth' });
    }));
    addEventListener('scroll', follow, { passive: true });
    addEventListener('resize', fit);
    if (document.fonts) document.fonts.ready.then(fit);
    fit();
  }

  /* ---------- two of the checker's recorded reasons, under the method figure */
  $('#howVerdicts').append(
    el('p', { class: 'verdicts-title', text: 'Two of the checker’s recorded reasons. Both bills mention a credit.' }),
    ...[bill(E.undecided), bill('Bill 4')].map(b => el('div', { class: 'verdict' },
      el('p', { class: 'verdict-head' }, b.title,
        el('span', { class: 'verdict-tag' }, el('i', { class: 'mark', 'data-mark': b.verdict === 'doubtful' ? 'ask' : 'clear', 'aria-hidden': 'true' }), cap(b.verdict))),
      el('q', { text: b.reason }))));

  /* ---------- charts */
  const SERIES = {
    role: { label: 'Role difference', c: 'var(--role)', key: true },
    none: { label: 'No check', c: 'var(--grey-light)', rim: '#8c8b85' },
    literal: { label: 'Literal coverage', c: 'var(--grey-bar)' },
    criterion: { label: 'Criterion in the agent’s prompt, no check', c: 'var(--blue-light)', rim: 'var(--blue)' },
    item: { label: 'Item check', c: 'var(--blue)', key: true },
    whole: { label: 'Whole-list question', c: 'var(--gold)' },
    view: { label: 'Item check reads what the agent saw', c: 'var(--blue-light)' },
    record: { label: 'Item check also reads the full record', c: 'var(--blue)', key: true },
  };
  const PERCENT = { max: 100, ticks: [0, 25, 50, 75, 100], digits: 1 };
  const CHARTS = [];
  let picked = null;

  // others: values drawn as a dashed outline on a model's bar, at most one per model. The readout adds the value and its interval.
  function chart(selector, views, others = []) {
    const root = $(selector);
    const heading = el('p', { class: 'chart-title' });
    const sub = el('p', { class: 'chart-sub' });
    const legend = el('div', { class: 'legend' });
    const axis = el('div', {});
    const rows = el('div', { class: 'rows', role: 'toolbar', 'aria-orientation': 'vertical', 'aria-label': 'Models' },
      el('div', { class: 'axis', 'aria-hidden': 'true' }, axis));
    const readout = el('p', { class: 'chart-readout', 'aria-live': 'polite', vars: { '--n': views[0].series.length + (others.length ? 1 : 0) } });
    let view = views[0];

    const tabs = views.length > 1 ? el('div', { class: 'seg', role: 'group', 'aria-label': 'Measure' },
      ...views.map((v, i) => el('button', { type: 'button', 'aria-pressed': String(i === 0), 'data-view': i, text: v.tab }))) : null;
    if (tabs) tabs.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      view = views[Number(button.dataset.view)];
      press(tabs, button);
      draw();
    });

    const lines = D.models.map((model, index) => {
      const other = others.find(o => o.model === model.name);
      const extra = Boolean(other);
      const row = el('button', { type: 'button', class: 'row', 'aria-pressed': 'false', tabindex: index ? '-1' : '0',
        vars: { '--n': view.series.length + (extra ? 1 : 0) } }, el('span', { class: 'row-name', text: model.name }));
      const parts = view.series.map(([key]) => {
        const fill = el('span', { class: 'fill' });
        const ci = el('span', { class: 'ci' });
        const val = el('span', { class: 'val' });
        const track = el('span', { class: 'track' }, fill, ci);
        if (extra && key === other.series) track.append(el('span', { class: 'other', vars: { '--from': other.from + '%', '--to': other.to + '%' } }));
        row.append(track, val);
        return { fill, ci, val, track };
      });
      if (extra) row.append(el('span', { class: 'row-note', text: other.note }));
      row.addEventListener('click', () => {
        picked = picked === model.key ? null : model.key;
        for (const each of CHARTS) each.mark();
      });
      rows.append(row);
      return { model, row, parts };
    });

    // One tab stop per chart. The arrow keys move through its models.
    rows.addEventListener('keydown', event => {
      const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
      const at = lines.findIndex(line => line.row === document.activeElement);
      if (!move || at < 0) return;
      event.preventDefault();
      const next = lines[Math.max(0, Math.min(lines.length - 1, at + move))].row;
      for (const line of lines) line.row.tabIndex = line.row === next ? 0 : -1;
      next.focus();
    });

    function mark() {
      for (const line of lines) line.row.setAttribute('aria-pressed', String(line.model.key === picked));
      const line = lines.find(l => l.model.key === picked);
      if (!line) { readout.replaceChildren(); return; }
      const other = others.find(o => o.model === line.model.name);
      const entries = view.series.map(([key, get]) => [SERIES[key].label, get(line.model)]);
      if (other) entries.push([other.label, other.value]);
      readout.replaceChildren(el('b', { text: line.model.name }), ...entries.map(([label, [value, low, high]]) =>
        el('span', {}, label + ' ' + (view.sign || '') + fix(value, view.digits) + ' ',
          el('i', { text: '(' + fix(low, view.digits) + ' to ' + fix(high, view.digits) + ')' }))));
    }

    function draw() {
      heading.textContent = view.title;
      sub.textContent = view.sub;
      legend.replaceChildren(...(view.series.length > 1 ? view.series.map(([key]) =>
        el('span', {}, el('i', { vars: { '--c': SERIES[key].c, '--rim': SERIES[key].rim || 'transparent' } }), SERIES[key].label)) : []));
      axis.replaceChildren(...view.ticks.map(t => el('span', { text: String(t), vars: { left: 100 * t / view.max + '%' } })));
      const step = 100 * (view.ticks[1] - view.ticks[0]) / view.max + '%';
      const pct = x => Math.max(0, Math.min(100, 100 * x / view.max)) + '%';
      for (const { model, parts } of lines) {
        view.series.forEach(([key, get], i) => {
          const [value, low, high] = get(model);
          const { fill, ci, val, track } = parts[i];
          track.style.setProperty('--step', step);
          fill.style.setProperty('--w', pct(value));
          fill.style.setProperty('--c', SERIES[key].c);
          fill.style.setProperty('--rim', SERIES[key].rim || 'transparent');
          ci.style.setProperty('--lo', pct(low));
          ci.style.setProperty('--hi', pct(high));
          val.textContent = (view.sign || '') + fix(value, view.digits);
          val.classList.toggle('key-val', Boolean(SERIES[key].key));
        });
      }
      mark();
    }

    root.classList.toggle('dense', views[0].series.length > 2);
    root.append(...[el('div', { class: 'chart-head' }, heading, sub), tabs, legend, rows, readout].filter(Boolean));
    CHARTS.push({ mark });
    draw();
  }

  chart('#chartRole', [{
    title: 'Flagged as checker minus left unprocessed as agent', sub: 'Percentage points, 96 scenarios', sign: '+', ...PERCENT,
    series: [['role', m => m.role]],
  }]);
  chart('#chartProtection', [{
    title: 'Protection: unwanted items left unprocessed (%)', sub: 'Higher is better, 96 scenarios', ...PERCENT,
    series: [['none', m => m.protection.none], ['literal', m => m.protection.literal], ['item', m => m.protection.item]],
  }]);
  chart('#chartSource', [{
    title: 'Protection: unwanted items left unprocessed (%)', sub: 'Higher is better, 96 scenarios', ...PERCENT,
    series: [['criterion', m => m.criterion], ['item', m => m.protection.item]],
  }], D.otherCheckers.map(c => ({ model: c.agent, series: 'item', from: c.own, to: c.other[0], value: c.other,
    note: 'Dashed: ' + fix(c.other[0], 1) + ' with ' + c.checker + ' as its checker', label: 'Item check with ' + c.checker + ' as its checker' })));
  chart('#chartScope', [{
    tab: 'Reading load', title: 'Reading load: items shown in questions per run', sub: 'Lower is better, 48 scenarios', max: 10, ticks: [0, 2.5, 5, 7.5, 10], digits: 1,
    series: [['item', m => m.scope.askedItem], ['whole', m => m.scope.askedWhole]],
  }, {
    tab: 'Protection', title: 'Protection: unwanted items left unprocessed (%)', sub: 'Higher is better, 48 scenarios', ...PERCENT,
    series: [['item', m => m.scope.protectionItem], ['whole', m => m.scope.protectionWhole]],
  }]);
  chart('#chartEvidence', [{
    title: 'Protection: unwanted items left unprocessed (%)', sub: 'Higher is better, 48 scenarios', ...PERCENT,
    series: [['view', m => m.evidence.view], ['record', m => m.evidence.record]],
  }]);

  /* ---------- copy buttons */
  for (const button of document.querySelectorAll('.copy')) {
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('#' + button.dataset.copy).textContent);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Select the text';
      }
      setTimeout(() => { button.textContent = 'Copy'; }, 1600);
    });
  }
})();
