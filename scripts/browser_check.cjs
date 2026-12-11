/* Optional browser regression checks. See README.md#browser-checks for setup. */
const { chromium, firefox, webkit } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(process.argv[2] || 'public');
const engine = process.env.BROWSER_ENGINE || 'chromium';
const output = fs.mkdtempSync(path.join(os.tmpdir(), `msrg-${engine}-`));
// Member-owned apps may use their own markup, external scripts and client routing.
// The shared site's browser contracts apply to Hugo pages, including its templates.
const staticRoot = path.resolve(__dirname, '../static');
const standalone = new Set(fs.readdirSync(staticRoot).filter(name =>
  name.startsWith('~') && fs.existsSync(path.join(staticRoot, name, 'index.html'))));
const files = fs.readdirSync(root, { recursive: true }).filter(file =>
  file.endsWith('.html') && !standalone.has(file.split(path.sep)[0]));
const routes = files.filter(file => !/http-equiv\s*=\s*["']?refresh/i.test(fs.readFileSync(path.join(root, file), 'utf8')))
  .map(file => '/' + file.replace(/index.html$/, ''));
const report = { engine, pages: routes.length, widths: [1440, 1024, 980, 768, 390, 320], overflow: [], errors: [], accessibility: [] };
report.pageCrawlSkipped = Boolean(process.env.SKIP_PAGE_CRAWL);
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
const server = http.createServer((request, response) => {
  let file = path.resolve(root, '.' + decodeURIComponent(new URL(request.url, 'http://localhost').pathname));
  if (!file.startsWith(root + path.sep) && file !== root) { response.writeHead(403).end(); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) { response.statusCode = 404; file = path.join(root, '404.html'); }
  response.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
  response.end(fs.readFileSync(file));
});
let browser;
(async () => {
  let base = process.env.SITE_BASE_URL?.replace(/\/$/, '');
  if (!base) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  report.baseURL = base;
  browser = await ({ chromium, firefox, webkit }[engine]).launch(
    process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } :
      process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {},
  );
  const createContext = async (options = {}, dismissNotice = true) => {
    const context = await browser.newContext(options);
    if (dismissNotice) await context.addInitScript(() => {
      try { localStorage.setItem('msrg_cookie_notice_accepted', 'true'); } catch { /* Initial blank documents have no storage. */ }
    });
    await context.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    context.on('page', page => page.on('pageerror', error => report.errors.push(error.message)));
    return context;
  };

  // Width is measured in CSS pixels: a scaled desktop can be below 980px.
  // Pixel density and a touchscreen must not independently collapse its menu.
  report.navigation = [];
  for (const options of [
    { deviceScaleFactor: 1 },
    { deviceScaleFactor: 1.25 },
    { deviceScaleFactor: 1.5 },
    { deviceScaleFactor: 2, hasTouch: true },
    { javaScriptEnabled: false },
  ]) {
    const responsiveContext = await createContext(options);
    const responsive = await responsiveContext.newPage();
    for (const width of [1440, 1100, 1024, 981, 980, 911, 853, 800, 768, 761, 760, 700, 390, 320]) {
      await responsive.setViewportSize({ width, height: 900 });
      await responsive.goto(base + '/');
      const desktop = width > 760;
      const scripted = options.javaScriptEnabled !== false;
      const label = `${width}px ${JSON.stringify(options)}`;
      assert.equal(await responsive.locator('[data-nav-toggle]').isVisible(), !desktop && scripted, `${label}: wrong menu layout`);
      assert.equal(await responsive.locator('#site-nav').isVisible(), desktop || !scripted, `${label}: wrong navigation visibility`);
      const layout = await responsive.evaluate(() => {
        const header = document.querySelector('.site-header').getBoundingClientRect();
        const brand = document.querySelector('.brand-row').getBoundingClientRect();
        const links = [...document.querySelectorAll('#site-nav > .nav-item > a')].map(link => {
          const rect = link.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
        });
        return {
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          columns: getComputedStyle(document.querySelector('.content-grid')).gridTemplateColumns.split(' ').length,
          linksFit: links.every(rect => rect.left >= brand.right && rect.right <= innerWidth && rect.top >= header.top && rect.bottom <= header.bottom),
          oneRow: links.every(rect => Math.abs(rect.top - links[0].top) < 1),
        };
      });
      assert.equal(layout.overflow, false, `${label}: horizontal overflow`);
      assert.equal(layout.columns, desktop ? 2 : 1, `${label}: wrong content layout`);
      if (desktop) {
        assert(layout.linksFit && layout.oneRow, `${label}: desktop links must fit beside the branding in one row`);
      }
      report.navigation.push({ width, ...options, desktop });
    }
    if (options.javaScriptEnabled !== false) {
      // Crossing the breakpoint must reset state in both directions without a reload.
      await responsive.locator('[data-nav-toggle]').click();
      await responsive.setViewportSize({ width: 800, height: 900 });
      await responsive.waitForFunction(() => document.querySelector('[data-nav-toggle]').getAttribute('aria-expanded') === 'false');
      assert(await responsive.locator('#site-nav').isVisible(), 'Resizing to desktop must reveal navigation');
      await responsive.setViewportSize({ width: 760, height: 900 });
      assert.equal(await responsive.locator('#site-nav').isVisible(), false, 'Returning to mobile must close the menu');
      await responsive.locator('[data-nav-toggle]').click();
      assert(await responsive.locator('#site-nav').isVisible(), 'Mobile menu must still open after resizing');
      await responsive.keyboard.press('Escape');
      assert.equal(await responsive.locator('#site-nav').isVisible(), false, 'Escape must close the mobile menu');
    }
    await responsiveContext.close();
  }
  console.log(`${engine}: ${report.navigation.length} desktop/mobile layout configurations passed`);
  if (process.env.RESPONSIVE_ONLY) {
    assert.deepEqual(report.errors, [], 'JavaScript errors found');
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(`Artifacts: ${output}`);
    return;
  }
  for (const width of process.env.SKIP_PAGE_CRAWL ? [] : report.widths) {
    const context = await createContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    for (const route of routes) {
      await page.goto(base + route, { waitUntil: 'domcontentloaded' });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      if (overflow) report.overflow.push({ route, width });
      assert.equal(await page.locator('h1').count(), 1, `${route}: expected one main heading`);
    }
    console.log(`${engine}: ${routes.length} pages checked at ${width}px`);
    await context.close();
  }

  const context = await createContext({ viewport: { width: 390, height: 667 }, hasTouch: true }, false);
  const page = await context.newPage();
  await page.goto(base + '/people/');
  await page.locator('[data-cookie-accept]').click();
  await page.reload();
  assert.equal(await page.locator('[data-cookie-notice]').isVisible(), false, 'Notice dismissal must persist');
  const menu = page.locator('[data-nav-toggle]');
  await menu.click();
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await menu.evaluate(element => element === document.activeElement), true);
  await menu.click();
  await page.locator('#site-nav a[href="/people/#alumni"]').click();
  assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'Same-page navigation must close menu');
  await page.waitForTimeout(400);
  assert(await page.locator('#alumni').evaluate(element => element.getBoundingClientRect().top >= 65), 'Alumni heading is hidden under header');
  await menu.click();
  await page.locator('#site-nav a[href="/data-sets/"]').click();
  await page.waitForURL('**/data-sets/');
  await page.setViewportSize({ width: 740, height: 390 });
  await menu.click();
  assert(await page.locator('#site-nav').evaluate(element => element.getBoundingClientRect().bottom <= innerHeight + 1), 'Landscape menu must fit the viewport');
  await page.locator('#site-nav a[href="/publications/"]').click();
  await page.waitForURL('**/publications/');
  await page.setViewportSize({ width: 390, height: 844 });
  const visible = page.locator('[data-publication-card]:visible');
  const total = Number(await page.locator('[data-publication-archive]').getAttribute('data-publication-total'));
  const pageCount = Math.min(total, 100);
  assert.equal(await visible.count(), pageCount);
  const waitForSearch = async (target = page) => target.waitForFunction(() => {
    const input = document.querySelector('[data-publication-search]');
    const params = new URL(location.href).searchParams;
    return (params.get('q') || params.get('author') || '') === input.value.trim() &&
      /^Showing|^0 publications$/.test(document.querySelector('[data-publication-count]').textContent);
  });
  const firstTitle = await visible.first().locator('h2').textContent();
  await page.locator('[data-publication-pagination]').first().getByText('Next', { exact: true }).click();
  await page.waitForURL('**/publications/page/2/');
  assert.equal(await visible.count(), Math.min(100, total - 100));
  assert.notEqual(await visible.first().locator('h2').textContent(), firstTitle);
  await page.goto(base + '/publications/');
  const search = page.locator('[data-publication-search]');
  await search.fill('Grier 2025'); await waitForSearch(); assert.equal(await visible.count(), 1);
  await search.fill('Woisetschlager'); await waitForSearch(); assert(await visible.count() > 0);
  await search.fill('Michael Dang’ana'); await waitForSearch(); assert(await visible.count() > 0);
  for (const [formerTitle, slug] of [
    ['When Agentic Executions Fail: Detecting and Localizing Runtime Faults from Telemetry', 'when-agentic-executions-fail-detecting-and-localizing-runtime-faults-from-telemetry'],
    ['GALA: Can Graph-Augmented Large Language Model Agentic Workflows Elevate Root Cause Analysis?', 'gala-graph-augmented-llm-agents-for-root-cause-analysis-and-incident-response-in-microservices'],
  ]) {
    await search.fill(formerTitle); await waitForSearch();
    assert.equal(await visible.count(), 1, 'The full former title must find its consolidated publication');
    assert.equal(await visible.locator('h2 a').getAttribute('href'), '/publications/' + slug + '/');
  }
  await search.fill('no-result-xyz'); await waitForSearch(); assert.equal(await visible.count(), 0);
  assert(await page.locator('[data-publication-empty]').isVisible());
  await page.locator('[data-publication-clear]').click(); await waitForSearch(); assert.equal(await visible.count(), pageCount);
  const publicationIndex = JSON.parse(fs.readFileSync(path.join(root, 'publications/index.json'), 'utf8'));
  const researchButtons = page.getByRole('group', { name: 'Research area', exact: true }).getByRole('button');
  assert.equal(await researchButtons.count(), 4, 'One All button and exactly three research areas');
  assert.equal(await page.locator('select[data-publication-research], [data-publication-tag]').count(), 0);
  for (const button of await researchButtons.all()) {
    await button.click();
    const area = await button.getAttribute('data-publication-research');
    await page.waitForFunction(area => new URL(location.href).searchParams.get('research') === (area === 'all' ? null : area), area);
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('[data-publication-research][aria-pressed="true"]').count(), 1);
    const expected = publicationIndex.filter(record => area === 'all' || record.research.includes(area));
    assert(expected.length > 0, 'Each research area must have publications');
    assert.deepEqual(await visible.locator('h2 a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
      expected.slice(0, 100).map(record => record.url), 'Results must use research areas');
  }
  await page.locator('[data-publication-clear]').click();
  const quantumButton = page.getByRole('button', { name: 'Quantum Computing Systems', exact: true });
  await quantumButton.focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => new URL(location.href).searchParams.get('research') === 'quantum-computing-systems');
  const quantumCount = await visible.count(); assert(quantumCount > 0 && quantumCount < total);
  await page.reload(); await waitForSearch(); assert.equal(await visible.count(), quantumCount, 'Filters must survive reload');
  assert.equal(await quantumButton.getAttribute('aria-pressed'), 'true');
  const quantumPaper = publicationIndex.find(record => record.research.includes('quantum-computing-systems'));
  await search.fill(quantumPaper.title); await waitForSearch();
  assert(await visible.getByRole('link', { name: quantumPaper.title, exact: true }).isVisible(), 'Text search combines with the selected area');
  assert.equal(await quantumButton.getAttribute('aria-pressed'), 'true');
  await page.locator('[data-publication-clear]').click(); await waitForSearch();
  assert.equal(await visible.count(), pageCount);
  assert.equal(await page.getByRole('button', { name: 'All research areas', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.goto(base + '/publications/?author=Grier+Jones'); await waitForSearch(); assert(await visible.count() >= 2);
  await page.goto(base + '/publications/?tag=invalid&research=invalid'); assert.equal(await visible.count(), pageCount);
  assert.equal(await page.getByRole('button', { name: 'All research areas', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.goto(base + '/publications/?tag=cloud-systems&research=quantum-computing-systems');
  await waitForSearch(); assert.equal(await visible.count(), quantumCount, 'Old topic URLs must not apply a hidden filter');
  await page.goto(base + '/research/quantum-computing-systems/');
  await page.getByRole('link', { name: 'Browse all publications in this area' }).click();
  await waitForSearch();
  assert.equal(await visible.count(), quantumCount);
  const aiopsRoute = '/research/rca-aiops/';
  const previousAiopsRoute = '/research/distributed-machine-learning/';
  const aiopsPublications = publicationIndex.filter(record => record.research.includes('rca-aiops'));
  for (const route of ['/', '/research/']) {
    await page.goto(base + route);
    const themeLinks = page.locator('.card-grid-wide .card-readmore');
    assert.equal(await themeLinks.count(), 3, 'Exactly three research areas');
    const areaURLs = await themeLinks.evaluateAll(links => links.map(link => link.getAttribute('href')).sort());
    assert(areaURLs.includes(aiopsRoute) && !areaURLs.includes(previousAiopsRoute), 'Research links must use the new canonical RCA URL');
    const menuURLs = await page.locator('#site-nav .nav-submenu a[href^="/research/"]').evaluateAll(links => links.map(link => link.getAttribute('href')).sort());
    assert.deepEqual(menuURLs, areaURLs, 'Every research area must be reachable from the header');
    assert.deepEqual(await page.locator('.site-footer .footer-list').first().locator('a').evaluateAll(links => links.map(link => link.getAttribute('href')).sort()), areaURLs);
  }
  for (const [area, route] of [
    ['quantum-computing-systems', '/research/quantum-computing-systems/'],
    ['rca-aiops', aiopsRoute],
    ['data-management', '/research/data-management/'],
  ]) {
    await page.goto(base + route);
    const expected = publicationIndex.filter(record => record.research.includes(area)).slice(0, 6).map(record => record.url);
    assert.deepEqual(await page.locator('#publications .list-card h3 a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
      expected, 'Every research area must use the same six-publication limit');
  }
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(base + aiopsRoute);
    assert.equal(await page.locator('h1').textContent(), 'Root Cause Analysis & AIOps');
    assert.equal(new URL(await page.locator('link[rel="canonical"]').getAttribute('href'), base).pathname, aiopsRoute);
    assert.deepEqual(await page.locator('.research-area > section .section-heading h2').allTextContents(),
      ['Research outcomes', 'Recent publications', 'Researchers in this area']);
    assert.deepEqual(await page.locator('#publications .list-card h3 a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
      aiopsPublications.slice(0, 6).map(record => record.url), 'The research page must show only its six most recent master references');
    assert.equal(await page.locator('#outcomes .card').count(), 6);
    assert.equal(await page.locator('.research-support-logos img').count(), 2);
    assert.equal(await page.locator('.research-diagrams img').count(), 2);
    assert(await page.locator('.page-hero').textContent().then(text => text.includes('grant ALLRP614128-25')));
    assert(await page.getByRole('link', { name: 'View the full MSRG team', exact: true }).isVisible());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    if (width !== 320) {
      await page.screenshot({ path: path.join(output, 'aiops-' + width + '.png') });
      for (const section of ['.research-diagrams', '#outcomes']) {
        await page.locator(section).screenshot({ path: path.join(output, 'aiops-' + section.replace(/^[.#]/, '') + '-' + width + '.png'),
          style: '.site-header { visibility: hidden !important; }' });
      }
    }
  }
  // Hugo aliases can use the production origin. Local previews use a relative baseURL.
  const alias = fs.readFileSync(path.join(root, 'research/distributed-machine-learning/index.html'), 'utf8');
  assert.match(alias, /http-equiv=["']?refresh/i);
  const aliasTarget = alias.match(/content=["']?[^>]*?url=([^"' >]+)/i)?.[1];
  assert.equal(new URL(aliasTarget, base).pathname, aiopsRoute, 'The former Distributed Machine Learning URL must redirect to the RCA page');
  if (new URL(aliasTarget, base).origin === new URL(base).origin) {
    for (const hash of ['', '#outcomes', '#publications', '#people']) {
      await page.goto(base + previousAiopsRoute + hash);
      await page.waitForURL(base + aiopsRoute + hash);
      if (hash) {
        await page.waitForFunction(hash => {
          const section = document.querySelector(hash);
          const top = section.getBoundingClientRect().top;
          return scrollY > 0 && top >= 0 && top < innerHeight;
        }, hash);
      }
    }
    await page.goto(base + previousAiopsRoute + '?source=bookmark#people');
    await page.waitForURL(base + aiopsRoute + '?source=bookmark#people');
    const aliasNoJSContext = await createContext({ javaScriptEnabled: false });
    const aliasNoJSPage = await aliasNoJSContext.newPage();
    await aliasNoJSPage.goto(base + previousAiopsRoute);
    await aliasNoJSPage.waitForURL(base + aiopsRoute);
    assert.equal(await aliasNoJSPage.locator('h1').textContent(), 'Root Cause Analysis & AIOps');
    await aliasNoJSContext.close();
  }
  for (const research of ['rca-aiops', 'distributed-machine-learning']) {
    await page.goto(base + '/publications/?research=' + research); await waitForSearch();
    assert.equal(new URL(page.url()).searchParams.get('research'), 'rca-aiops');
    assert.deepEqual(await visible.locator('h2 a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
      aiopsPublications.map(record => record.url), 'Old and new archive links must select the same combined area');
  }
  await page.goto(base + '/publications/?research=distributed-machine-learning&q=GALA&page=1'); await waitForSearch();
  assert.equal(new URL(page.url()).searchParams.get('research'), 'rca-aiops');
  assert.equal(new URL(page.url()).searchParams.get('q'), 'GALA');
  assert.equal(new URL(page.url()).searchParams.get('page'), '1');
  const oldQueryMatches = await visible.locator('h2 a').allTextContents();
  assert(oldQueryMatches.length > 0);
  await page.goto(base + '/publications/?research=quantum-computing-systems'); await waitForSearch();
  await page.goBack(); await waitForSearch();
  assert.deepEqual(await visible.locator('h2 a').allTextContents(), oldQueryMatches, 'Back must restore the canonicalized legacy query');
  await page.reload(); await waitForSearch();
  assert.deepEqual(await visible.locator('h2 a').allTextContents(), oldQueryMatches);
  await page.setViewportSize({ width: 390, height: 667 });
  await page.goto(base + '/people/');
  assert.equal(await page.locator('.person-card h3 a, .alumni-list li > span:first-child a').count(), 0, 'Member names must be plain text');
  // Pages scroll freely. Snapping to section starts used to move the page under a click and swallow it.
  const scrollContext = await createContext();
  const scrollPage = await scrollContext.newPage();
  await scrollPage.bringToFront();
  for (const route of ['/', '/people/', '/research/', '/data-sets/']) {
    await scrollPage.goto(base + route);
    assert.equal(await scrollPage.evaluate(() => getComputedStyle(document.documentElement).scrollSnapType), 'none', `${route}: pages must not snap while scrolling`);
  }
  const rosterRoutes = ['/people/', '/research/quantum-computing-systems/', '/research/rca-aiops/', '/research/data-management/'];
  report.scrolling = [];
  for (const { width, height } of [{ width: 1440, height: 900 }, { width: 390, height: 900 }]) {
    const viewportLabel = `${width}x${height}px`;
    const checks = { width, height, groupStarts: 0, textClicks: 0, sectionLinks: 0 };
    report.scrolling.push(checks);
    await scrollPage.setViewportSize({ width, height });
    for (const route of rosterRoutes) {
      const label = `${route} at ${viewportLabel}`;
      const open = async url => {
        await scrollPage.goto(url);
        // Measure positions independently of smooth-scroll animation timing.
        await scrollPage.addStyleTag({ content: 'html { scroll-behavior: auto !important; }' });
        await scrollPage.evaluate(() => document.fonts.ready);
        await scrollPage.waitForTimeout(100);
      };
      const settle = async () => {
        let previous = await scrollPage.evaluate(() => scrollY);
        let stable = 0;
        for (let attempt = 0; attempt < 30; attempt++) {
          await scrollPage.waitForTimeout(100);
          const current = await scrollPage.evaluate(() => scrollY);
          stable = Math.abs(current - previous) < 0.25 ? stable + 1 : 0;
          if (stable >= 3) return current;
          previous = current;
        }
        throw new Error(`${label}: scroll position did not settle`);
      };
      // Scroll so the element starts 40px below the navigation, where snapping used to pull the page.
      const placeBelowNavigation = async locator => {
        const target = await locator.evaluate(element => Math.round(element.getBoundingClientRect().top + scrollY
          - document.querySelector('.site-header').getBoundingClientRect().bottom - 40));
        await scrollPage.evaluate(top => window.scrollTo({ top, behavior: 'instant' }), target);
        return target;
      };
      const sectionGap = selector => scrollPage.evaluate(selector => ({
        gap: document.querySelector(selector).getBoundingClientRect().top - document.querySelector('.site-header').getBoundingClientRect().bottom,
        atBottom: Math.ceil(scrollY + innerHeight) >= document.documentElement.scrollHeight - 1,
      }), selector);
      await open(base + route);
      if (route.startsWith('/research/')) {
        const opening = await scrollPage.evaluate(() => {
          const hero = document.querySelector('.research-area .page-hero');
          const navigation = document.querySelector('.site-header').getBoundingClientRect();
          return {
            scroll: scrollY,
            gap: hero.querySelector('.eyebrow').getBoundingClientRect().top - navigation.bottom,
            border: parseFloat(getComputedStyle(hero).borderTopWidth),
          };
        });
        assert(Math.abs(opening.scroll) < 1, `${label}: the page must open at the top`);
        assert(opening.gap >= 16 && opening.gap <= 24, `${label}: opening spacing must be compact and visible`);
        assert.equal(opening.border, 0, `${label}: no colored line above the research header`);
        await scrollPage.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }));
        // Earlier clicks can leave the pointer outside a narrower viewport; wheel over the navigation.
        await scrollPage.mouse.move(0, 0);
        await scrollPage.mouse.wheel(0, -1500);
        await scrollPage.waitForTimeout(500);
        assert(Math.abs(await scrollPage.evaluate(() => scrollY)) < 1, `${label}: scrolling back up must reach the page top`);
      }
      const group = scrollPage.locator('.roster-group').filter({ has: scrollPage.locator('.section-context-sub', { hasText: /^PhD$/ }) });
      const groupTarget = await placeBelowNavigation(group);
      assert(Math.abs(await settle() - groupTarget) < 2, `${label}: a group start near the navigation must not pull the page`);
      checks.groupStarts++;
      if (route.startsWith('/research/')) {
        // The reported case: a click just above the first group moved the page instead of following the team link.
        const intro = scrollPage.locator('#people .section-heading p');
        const introTarget = await placeBelowNavigation(intro);
        assert(Math.abs(await settle() - introTarget) < 2, `${label}: the team introduction must stay where scrolling left it`);
        const box = await intro.boundingBox();
        await scrollPage.mouse.click(box.x + 8, box.y + 8);
        assert(Math.abs(await settle() - introTarget) < 2, `${label}: clicking the team introduction must not move the page`);
        checks.textClicks++;
        for (const hash of ['#people', '#outcomes']) {
          const chip = scrollPage.locator(`.research-stats a[href="${hash}"]`);
          if (!await chip.count()) continue;
          await scrollPage.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
          await chip.click();
          await settle();
          const { gap, atBottom } = await sectionGap(hash);
          assert(Math.abs(gap) < 2 || (atBottom && gap > 0), `${label}: the ${hash} chip must land its section right below the navigation (gap ${gap}px)`);
          checks.sectionLinks++;
        }
        await scrollPage.evaluate(top => window.scrollTo({ top, behavior: 'instant' }), introTarget);
        await Promise.all([
          scrollPage.waitForURL(url => url.pathname.endsWith('/people/')),
          scrollPage.getByRole('link', { name: 'View the full MSRG team', exact: true }).click(),
        ]);
      } else {
        await open(base + route + '#alumni');
        await settle();
        const { gap } = await sectionGap('#alumni');
        assert(Math.abs(gap) < 2, `${label}: the Alumni menu link must land its section right below the navigation (gap ${gap}px)`);
        checks.sectionLinks++;
      }
    }
    console.log(`${engine}: ${viewportLabel} free-scrolling checks passed (${checks.groupStarts} group starts, ${checks.textClicks} text clicks, ${checks.sectionLinks} section links)`);
  }
  await scrollContext.close();
  async function openPersonalPage() {
    const [personal] = await Promise.all([
      page.waitForEvent('popup'),
      page.locator('#member-thomas-trenty').getByRole('link', { name: 'MSRG personal page', exact: true }).click(),
    ]);
    await personal.waitForURL('**/~thomas-trenty/');
    await personal.getByRole('link', { name: 'MSRG people', exact: true }).click();
    await personal.waitForURL('**/people/');
    await personal.close();
  }
  await openPersonalPage();
  assert.equal(await page.locator('#member-hans-arno-jacobsen').getByRole('link', { name: 'External personal website', exact: true }).getAttribute('href'), 'https://www.eecg.toronto.edu/~jacobsen');
  await page.goto(base + '/research/quantum-computing-systems/');
  await openPersonalPage();
  for (const slug of ['hans-arno-jacobsen', 'grier-jones']) {
    const removed = await page.goto(base + `/people/${slug}/`);
    assert.equal(removed.status(), 404, 'Individual member pages must not be generated');
  }
  await page.goto(base + '/missing-page/'); assert(await page.getByRole('heading', { name: 'Page not found' }).isVisible());

  await page.goto(base + '/');
  const typingInput = page.locator('[data-msrg-input]');
  await typingInput.pressSequentially('msrg', { delay: 90 });
  assert.equal(await page.locator('[data-msrg-rounds]').textContent(), '1', 'Touch keyboard must complete a round');
  await page.waitForTimeout(650);
  await typingInput.fill('x'); assert.equal(await typingInput.inputValue(), '', 'Reject wrong letters');
  await typingInput.evaluate(element => element.blur());
  await page.keyboard.type('msrg', { delay: 90 });
  assert.equal(await page.locator('[data-msrg-rounds]').textContent(), '2', 'Hardware keyboard must complete a round');

  for (const route of ['/', '/people/', '/publications/', '/research/quantum-computing-systems/', '/research/rca-aiops/', '/data-sets/begen/', '/~thomas-trenty/', '/data-sets/']) {
    await page.goto(base + route);
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
    const results = await page.evaluate(async () => axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'] } }));
    report.accessibility.push({ route, violations: results.violations.map(item => ({ id: item.id, impact: item.impact, targets: item.nodes.map(node => node.target) })) });
  }
  await page.goto(base + '/people/');
  await page.screenshot({ path: path.join(output, 'people-phone.png') });
  await page.locator('[data-nav-toggle]').click();
  await page.screenshot({ path: path.join(output, 'menu-phone.png') });
  await page.goto(base + '/publications/');
  await page.screenshot({ path: path.join(output, 'publications-phone.png') });
  await page.setViewportSize({ width: 320, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'Research buttons must fit narrow phones');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: path.join(output, 'publications-desktop.png') });
  await page.goto(base + '/people/');
  await page.screenshot({ path: path.join(output, 'people-desktop.png') });
  await context.close();

  const noJS = await createContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  const plain = await noJS.newPage();
  await plain.goto(base + '/'); assert(await plain.locator('#site-nav').isVisible(), 'Navigation needs a no-JS fallback');
  await plain.locator('#site-nav a[href="/publications/"]').click();
  assert.equal(await plain.locator('[data-publication-card]:visible').count(), pageCount);
  assert.equal(await plain.locator('[data-publication-controls]').isVisible(), false);
  await plain.locator('[data-publication-pagination]').first().getByText('Next', { exact: true }).click();
  await plain.waitForURL('**/publications/page/2/');
  assert.equal(await plain.locator('[data-publication-card]:visible').count(), Math.min(100, total - 100));
  await noJS.close();

  const blockedStorage = await createContext({ viewport: { width: 390, height: 844 } }, false);
  await blockedStorage.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
    Object.defineProperty(document, 'cookie', { get() { throw new Error('Cookies unavailable'); }, set() { throw new Error('Cookies unavailable'); } });
  });
  const blocked = await blockedStorage.newPage();
  await blocked.goto(base + '/publications/');
  await blocked.locator('[data-cookie-accept]').click();
  await blocked.locator('[data-publication-search]').fill('Q-DICE');
  await waitForSearch(blocked);
  assert.equal(await blocked.locator('[data-publication-card]:visible').count(), 1);
  await blockedStorage.close();

  // Filtering must search beyond the first page while keeping the DOM bounded.
  const largeContext = await createContext({ viewport: { width: 390, height: 844 } });
  const largePage = await largeContext.newPage();
  const seed = JSON.parse(fs.readFileSync(path.join(root, 'publications/index.json'), 'utf8'))[0];
  const largeIndex = Array.from({ length: 10000 }, (_, i) => ({ ...seed,
    title: `Stress publication ${i}`, url: seed.url, search: `${seed.search} stress record${i}` }));
  let indexLoads = 0;
  await largeContext.route('**/publications/index.json', route => {
    indexLoads++;
    return route.fulfill({ json: largeIndex });
  });
  await largePage.goto(base + '/publications/');
  assert.equal(indexLoads, 0, 'Ordinary browsing should not load the search index');
  await largePage.locator('[data-publication-search]').fill('stress');
  await waitForSearch(largePage);
  assert.equal(await largePage.locator('[data-publication-card]').count(), 100);
  assert.match(await largePage.locator('[data-publication-count]').textContent(), /of 10000 publications/);
  await largePage.locator('[data-publication-pagination]').first().getByText('Next', { exact: true }).click();
  await largePage.waitForFunction(() => document.querySelector('[data-publication-count]').textContent.startsWith('Showing 101'));
  assert.equal(await largePage.locator('[data-publication-card]').count(), 100);
  await largePage.goBack();
  await largePage.waitForFunction(() => document.querySelector('[data-publication-count]').textContent.startsWith('Showing 1–100'));
  const searchStarted = performance.now();
  await largePage.locator('[data-publication-search]').fill('record9999');
  await waitForSearch(largePage);
  report.publicationSearch10000Ms = Math.round(performance.now() - searchStarted);
  assert.equal(await largePage.locator('[data-publication-card]').count(), 1);
  assert.equal(await largePage.locator('[data-publication-card] h2').textContent(), 'Stress publication 9999');
  assert.equal(indexLoads, 1, 'Reuse the index between searches and pages');
  await largeContext.close();

  const retryContext = await createContext();
  const retryPage = await retryContext.newPage();
  await retryContext.route('**/publications/index.json', route => route.abort());
  await retryPage.goto(base + '/publications/');
  await retryPage.locator('[data-publication-search]').fill('Q-DICE');
  await retryPage.locator('[data-publication-error]').waitFor({ state: 'visible' });
  assert.equal(await retryPage.locator('[data-publication-card]').count(), pageCount);
  assert(await retryPage.locator('[data-publication-pagination] a[rel="next"]').first().isVisible());
  await retryContext.unroute('**/publications/index.json');
  await retryPage.locator('[data-publication-retry]').click();
  await waitForSearch(retryPage);
  assert.equal(await retryPage.locator('[data-publication-card]').count(), 1);
  assert.equal(await retryPage.locator('[data-publication-error]').isVisible(), false);
  await retryContext.close();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  assert.deepEqual(report.overflow, [], 'Horizontal overflow found');
  assert.deepEqual(report.errors, [], 'JavaScript errors found');
  assert(report.accessibility.every(item => item.violations.length === 0), 'Accessibility violations found');
  console.log(`${engine}: responsive, interaction, accessibility, no-JS, and storage-disabled checks passed. Artifacts: ${output}`);
})().catch(error => {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.error(error); console.error(`Artifacts: ${output}`); process.exitCode = 1;
}).finally(async () => { if (browser) await browser.close(); if (server.listening) server.close(); });
