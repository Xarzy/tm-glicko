import { Hono } from 'hono';
import { join } from 'node:path';
import type { WebsiteDataSource } from './data';
import { htmlLoadingResponse, htmlResponse, Layout } from './html';
import { renderLegalPage } from './legalPages';
import { renderRatingsGuide } from './pages/ratings-guide';
import { renderLeaderboard } from './pages/leaderboard';
import { renderDuel } from './pages/duel';
import { CotdList } from './components/cotd-list';
import { parsePaginationPage } from './components/pagination';
import { renderCotdDetail } from './pages/cotd';
import { PLAYER_COTD_PAGE_SIZE, renderPlayerCotdResultsFragment, renderPlayerProfile } from './pages/player';
import { TRACKMANIA_RANKS } from '../rankService';

const rankIconFiles = new Set(TRACKMANIA_RANKS.map(rank => rank.iconFile));

async function getDataSource(data?: WebsiteDataSource): Promise<WebsiteDataSource> {
  return data ?? (await import('./data')).websiteData;
}

function initialPageResponse(request: Request, title: string): Response | null {
  return request.headers.get('X-Requested-With') === 'TM-Glicko-Navigation'
    ? null
    : htmlLoadingResponse(title);
}

export function createWebsiteApp(data?: WebsiteDataSource) {
  const app = new Hono();

  app.use('*', async (context, next) => {
    if (context.req.path !== '/health' && context.req.method !== 'GET' && context.req.method !== 'HEAD') {
      return context.text('Method not allowed', 405, { allow: 'GET, HEAD' });
    }
    const started = performance.now();
    try {
      await next();
    } finally {
      console.info(
        `[web-timing] ${context.req.method} ${context.req.path} request total: ${(performance.now() - started).toFixed(1)}ms`,
      );
    }
  });

  app.all('/health', context => context.json({ status: 'ok' }));
  app.get('/images/:imageName', async context => {
    const imageName = context.req.param('imageName');
    if (!rankIconFiles.has(imageName)) return context.text('Not found', 404);

    const image = Bun.file(join(import.meta.dir, '../../../images', imageName));
    if (!(await image.exists())) {
      console.error(`[web] Rank icon is missing from images/${imageName}.`);
      return context.text('Rank icon is unavailable.', 500);
    }
    return new Response(image, {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'public, max-age=86400',
      },
    });
  });
  app.get('/favicon.ico', async context => {
    const favicon = Bun.file(join(import.meta.dir, '../../../public/favicon.ico'));
    if (!(await favicon.exists())) {
      console.error('[web] Favicon is missing from public/favicon.ico.');
      return context.text('Website favicon is unavailable.', 500);
    }
    return new Response(favicon, {
      headers: {
        'content-type': 'image/x-icon',
        'cache-control': 'no-cache',
      },
    });
  });
  app.get('/assets/site.css', async context => {
    const stylesheet = Bun.file(join(import.meta.dir, '../../../public/site.css'));
    if (!(await stylesheet.exists())) {
      console.error('[web] Tailwind stylesheet is missing; run `bun run build:css`.');
      return context.text('Website stylesheet is unavailable.', 500);
    }
    return new Response(stylesheet, {
      headers: {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'no-cache',
      },
    });
  });
  app.get('/assets/site.js', async context => {
    const script = Bun.file(join(import.meta.dir, '../../../public/site.js'));
    if (!(await script.exists())) {
      console.error('[web] website navigation script is missing.');
      return context.text('Website navigation is unavailable.', 500);
    }
    return new Response(script, {
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
      },
    });
  });
  app.on(['GET', 'HEAD'], '/', async context =>
    initialPageResponse(context.req.raw, 'Leaderboard')
      ?? renderLeaderboard(new URL(context.req.url), true, await getDataSource(data))
  );
  app.on(['GET', 'HEAD'], '/leaderboard', async context =>
    initialPageResponse(context.req.raw, 'Leaderboard')
      ?? renderLeaderboard(new URL(context.req.url), false, await getDataSource(data))
  );
  app.on(['GET', 'HEAD'], '/duel', async context => {
    const initialResponse = initialPageResponse(context.req.raw, 'Player duel');
    if (initialResponse) return initialResponse;
    return renderDuel(new URL(context.req.url), await getDataSource(data));
  });
  app.on(['GET', 'HEAD'], '/cotd', async context => {
    const initialResponse = initialPageResponse(context.req.raw, 'Recent COTDs');
    if (initialResponse) return initialResponse;
    const source = await getDataSource(data);
    return htmlResponse('Recent COTDs', <CotdList days={await source.getRecentProcessedCotdDays(50)} />);
  });
  app.on(['GET', 'HEAD'], '/terms', () => renderLegalPage('terms'));
  app.on(['GET', 'HEAD'], '/privacy', () => renderLegalPage('privacy'));
  app.on(['GET', 'HEAD'], '/ratings', () => renderRatingsGuide());
  app.on(['GET', 'HEAD'], '/players/:accountId/cotd-results', async context => {
    const accountId = context.req.param('accountId');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) {
      return htmlResponse('Not found', <><h1>Page not found</h1><p><a href="/">Go to the leaderboard</a></p></>, 404);
    }
    const url = new URL(context.req.url);
    const page = parsePaginationPage(url);
    if (page === null) {
      return htmlResponse('Player profile', <><h1>Invalid page</h1><p>Page must be a positive integer.</p></>, 400);
    }
    const source = await getDataSource(data);
    const cotdPage = await source.getPlayerCotdResults(accountId, page, PLAYER_COTD_PAGE_SIZE);
    const pageCount = Math.ceil(cotdPage.total / PLAYER_COTD_PAGE_SIZE);
    if (pageCount > 0 && page > pageCount) {
      url.searchParams.set('page', String(pageCount));
      return Response.redirect(url, 302);
    }
    return renderPlayerCotdResultsFragment(cotdPage, accountId, page);
  });
  app.on(['GET', 'HEAD'], '/players/:accountId', async context => {
    const accountId = context.req.param('accountId');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) {
      return htmlResponse('Not found', <><h1>Page not found</h1><p><a href="/">Go to the leaderboard</a></p></>, 404);
    }
    const initialResponse = initialPageResponse(context.req.raw, 'Player profile');
    if (initialResponse) return initialResponse;
    const source = await getDataSource(data);
    const url = new URL(context.req.url);
    const page = parsePaginationPage(url);
    if (page === null) {
      return htmlResponse('Player profile', <><h1>Invalid page</h1><p>Page must be a positive integer.</p></>, 400);
    }
    const profile = await source.getPlayerProfile(accountId);
    if (!profile || profile.status === 'unranked') return renderPlayerProfile(profile, accountId);

    const cotdPage = await source.getPlayerCotdResults(accountId, page, PLAYER_COTD_PAGE_SIZE);
    const pageCount = Math.ceil(cotdPage.total / PLAYER_COTD_PAGE_SIZE);
    if (pageCount > 0 && page > pageCount) {
      url.searchParams.set('page', String(pageCount));
      return Response.redirect(url, 302);
    }
    return renderPlayerProfile(profile, accountId, cotdPage, page);
  });
  app.on(['GET', 'HEAD'], '/cotd/:cupId', async context => {
    const rawCupId = context.req.param('cupId');
    if (!/^\d+$/.test(rawCupId)) {
      return htmlResponse('Invalid COTD', <h1>Invalid COTD ID</h1>, 400);
    }
    const cupId = Number(rawCupId);
    if (!Number.isSafeInteger(cupId) || cupId < 1) {
      return htmlResponse('Invalid COTD', <h1>Invalid COTD ID</h1>, 400);
    }
    const initialResponse = initialPageResponse(context.req.raw, 'COTD results');
    if (initialResponse) return initialResponse;
    const source = await getDataSource(data);
    return renderCotdDetail(await source.getCotdDetail(cupId));
  });

  app.onError((error, context) => {
    console.error(`[web] request failed for ${context.req.path}:`, error);
    return context.text('The website could not load this page. Please try again shortly.', 500, {
      'cache-control': 'no-store',
    });
  });
  app.notFound(() => htmlResponse(
    'Not found',
    <><h1>Page not found</h1><p><a href="/">Go to the leaderboard</a></p></>,
    404,
  ));

  return app;
}
