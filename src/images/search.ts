import { ImageEngineError } from './errors.js';
import { filterValues } from '../engine/filters.js';

const HUB_SEARCH_URL = new URL('https://hub.docker.com/v2/search/repositories/');
const HUB_PAGE_SIZE = 100;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 10_000;
const DEFAULT_RESULT_LIMIT = 25;

export type ImageSearchResult = Readonly<{
  description: string;
  is_automated: false;
  is_official: boolean;
  name: string;
  star_count: number;
}>;

type SearchFilters = Readonly<{
  official?: readonly boolean[];
  stars?: readonly number[];
}>;

type HubSearchResult = Readonly<{
  repo_name: string;
  short_description?: string | null;
  star_count: number;
  is_official: boolean;
}>;

type HubSearchPage = Readonly<{
  next?: string | null;
  results: readonly HubSearchResult[];
}>;

export async function searchImages(
  term: string,
  options: Readonly<{ limit?: number; filters?: string; signal?: AbortSignal }> = {},
): Promise<readonly ImageSearchResult[]> {
  const limit = options.limit ?? DEFAULT_RESULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < -1) {
    throw new ImageEngineError(400, 'limit must be an integer greater than or equal to -1');
  }
  if (limit === 0) {return [];}

  const filters = parseSearchFilters(options.filters);
  const results: ImageSearchResult[] = [];
  const visited = new Set<string>();
  const initial = new URL(HUB_SEARCH_URL);
  initial.searchParams.set('query', term);
  initial.searchParams.set('page_size', String(HUB_PAGE_SIZE));
  let pageUrl: URL | undefined = initial;

  while (pageUrl) {
    const key = pageUrl.toString();
    if (visited.has(key) || visited.size >= MAX_PAGES) {
      throw new ImageEngineError(500, 'Docker Hub search pagination did not make progress');
    }
    visited.add(key);
    const page = await fetchSearchPage(pageUrl, options.signal);
    for (const item of page.results) {
      if (!matchesSearchFilters(item, filters)) {continue;}
      results.push({
        description: item.short_description ?? '',
        is_automated: false,
        is_official: item.is_official,
        name: item.repo_name,
        star_count: item.star_count,
      });
      if (limit !== -1 && results.length >= limit) {return results;}
    }
    pageUrl = nextSearchPage(page.next);
  }

  return results;
}

function parseSearchFilters(value: string | undefined): SearchFilters {
  if (value === undefined || value === '') {return {};}
  let parsed: unknown;
  try {parsed = JSON.parse(value) as unknown;}
  catch {throw new ImageEngineError(400, 'filters must be a JSON object');}
  if (!isRecord(parsed)) {throw new ImageEngineError(400, 'filters must be a JSON object');}

  const filters: { official?: readonly boolean[]; stars?: readonly number[] } = {};
  for (const [key, rawValues] of Object.entries(parsed)) {
    const normalized = filterValues(rawValues);
    if (!normalized) {
      throw new ImageEngineError(400, 'filter ' + key + ' must contain string values');
    }
    if (normalized.length === 0) {throw new ImageEngineError(400, 'filter ' + key + ' must contain at least one value');}
    if (key === 'is-official') {
      const values = normalized.map((item) => {
        if (item === 'true') {return true;}
        if (item === 'false') {return false;}
        throw new ImageEngineError(400, 'is-official filter values must be true or false');
      });
      filters.official = values;
      continue;
    }
    if (key === 'stars') {
      const values = normalized.map((item) => {
        const stars = Number(item);
        if (!Number.isSafeInteger(stars) || stars < 0) {
          throw new ImageEngineError(400, 'stars filter values must be non-negative integers');
        }
        return stars;
      });
      filters.stars = values;
      continue;
    }
    throw new ImageEngineError(400, 'Unsupported image search filter: ' + key);
  }
  return filters;
}

function matchesSearchFilters(item: HubSearchResult, filters: SearchFilters): boolean {
  if (filters.official && !filters.official.includes(item.is_official)) {return false;}
  if (filters.stars && !filters.stars.some((stars) => item.star_count >= stars)) {return false;}
  return true;
}

async function fetchSearchPage(url: URL, signal?: AbortSignal): Promise<HubSearchPage> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'docker-typescript-engine' },
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new ImageEngineError(500, 'Docker Hub search request failed: ' + errorMessage(error), { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ImageEngineError(500, 'Docker Hub search failed with HTTP ' + response.status);
  }

  let body: unknown;
  try {body = JSON.parse((await readResponseLimited(response)).toString('utf8')) as unknown;}
  catch (error) {
    if (error instanceof ImageEngineError) {throw error;}
    throw new ImageEngineError(500, 'Docker Hub returned invalid JSON for an image search: ' + errorMessage(error));
  }
  if (!isRecord(body) || !Array.isArray(body.results)) {
    throw new ImageEngineError(500, 'Docker Hub returned an invalid image search response');
  }
  const results = body.results.map(parseHubSearchResult);
  const next = body.next;
  if (next !== null && next !== undefined && typeof next !== 'string') {
    throw new ImageEngineError(500, 'Docker Hub returned an invalid image search page link');
  }
  return { results, ...(typeof next === 'string' ? { next } : {}) };
}

function parseHubSearchResult(value: unknown): HubSearchResult {
  if (!isRecord(value) || typeof value.repo_name !== 'string' || value.repo_name.length === 0
    || typeof value.is_official !== 'boolean' || typeof value.star_count !== 'number'
    || !Number.isSafeInteger(value.star_count) || value.star_count < 0
    || (value.short_description !== undefined && value.short_description !== null && typeof value.short_description !== 'string')) {
    throw new ImageEngineError(500, 'Docker Hub returned an invalid image search result');
  }
  const shortDescription = value.short_description;
  return {
    repo_name: value.repo_name,
    ...(shortDescription !== undefined ? { short_description: shortDescription as string | null } : {}),
    star_count: value.star_count,
    is_official: value.is_official,
  };
}

function nextSearchPage(value: string | null | undefined): URL | undefined {
  if (value === null || value === undefined || value === '') {return undefined;}
  let parsed: URL;
  try {parsed = new URL(value, HUB_SEARCH_URL);}
  catch {throw new ImageEngineError(500, 'Docker Hub returned an invalid image search page link');}
  if (parsed.origin !== HUB_SEARCH_URL.origin || parsed.pathname !== HUB_SEARCH_URL.pathname
    || parsed.username !== '' || parsed.password !== '') {
    throw new ImageEngineError(500, 'Docker Hub returned an image search page link outside its search endpoint');
  }
  return parsed;
}

async function readResponseLimited(response: Response): Promise<Buffer> {
  if (!response.body) {return Buffer.alloc(0);}
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {break;}
      const chunk = Buffer.from(result.value);
      size += chunk.length;
      if (size > MAX_PAGE_BYTES) {
        await reader.cancel();
        throw new ImageEngineError(500, 'Docker Hub image search response exceeded the configured size limit');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
