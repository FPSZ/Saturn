import { createServer } from 'node:http';
import { lookup } from 'node:dns/promises';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { JsonValue, ToolContext } from '@saturn-universe/core';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { loadHostConfiguration } from '../../host-configuration.js';
import { formatProviderCatalog, parseProviderToml } from '../../provider-catalog.js';
import { resolveWebSearchKey, webSearchConfig } from '../../user-config.js';
import { describeWebFetchError, fetchPublicPage, matchesNoProxy, resolveEnvProxy } from './web-fetch.js';
import { createWebToolBindings } from './web-search-tools-plugin.js';

vi.mock('node:dns/promises', { spy: true });

const key = 'fixture-web-secret';
const context = { signal: new AbortController().signal } as ToolContext;
const dns = vi.mocked<(hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>>(lookup);
const publicAddress = { address: '93.184.215.14', family: 4 };

beforeAll(async () => {
  await fetch('data:,'); // Initialize Node's native dispatcher before replacing fetch.
});

beforeEach(() => {
  // Keep direct requests independent of the runner's proxy. Proxy tests supply their own environment.
  vi.stubEnv('NO_PROXY', '*');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  dns.mockReset();
});

const expectedUrl = 'https://example.test/post';
const sample = { title: 'Result', url: expectedUrl };
const date = '2026-11-01';
const cases = [
  {
    provider: 'tavily',
    url: 'https://api.tavily.com/search',
    header: 'authorization',
    credential: 'Bearer ' + key,
    body: { query: 'public docs', max_results: 1, topic: 'news' },
    payload: { results: [{ ...sample, content: 'x'.repeat(2400), published_date: date }, sample] },
  },
  {
    provider: 'brave',
    url: 'https://api.search.brave.com/res/v1/web/search?q=public+docs+news&count=1',
    header: 'x-subscription-token',
    credential: key,
    payload: { web: { results: [{ ...sample, description: 'x'.repeat(2400), page_age: date }, sample] } },
  },
  {
    provider: 'serper',
    base: 'https://proxy.example.test/search-service/',
    url: 'https://proxy.example.test/search-service/search',
    header: 'x-api-key',
    credential: key,
    body: { q: 'public docs news', num: 1 },
    payload: {
      organic: [{ title: sample.title, link: expectedUrl, snippet: 'x'.repeat(2400), date }, sample],
    },
  },
  {
    provider: 'exa',
    url: 'https://api.exa.ai/search',
    header: 'x-api-key',
    credential: key,
    body: { query: 'public docs news', numResults: 1, contents: { highlights: true } },
    payload: { results: [{ ...sample, highlights: ['x'.repeat(2400)], publishedDate: date }, sample] },
  },
  {
    provider: 'custom',
    base: 'https://proxy.example.test/query?format=json',
    url: 'https://proxy.example.test/query?format=json',
    header: 'authorization',
    credential: 'Bearer ' + key,
    body: { query: 'public docs', max_results: 1, topic: 'news' },
    payload: [{ ...sample, snippet: 'x'.repeat(2400), publishedDate: date }, sample],
  },
] as const;

it.each(cases)('normalizes and bounds $provider results and uses its request format', async (fixture) => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(fixture.payload));
  vi.stubGlobal('fetch', request);
  const config = webSearchConfig.parse({
    provider: fixture.provider,
    ...('base' in fixture ? { base_url: fixture.base } : {}),
  });
  const [search] = createWebToolBindings(config, key);
  const result = await search!.handler.invoke(
    { query: 'public docs', max_results: 1, topic: 'news' },
    context,
  );
  const [url, init] = request.mock.calls[0]!;
  expect(String(url)).toBe(fixture.url);
  expect(init).toMatchObject({
    method: 'body' in fixture ? 'POST' : 'GET',
    redirect: 'error',
    signal: expect.any(AbortSignal),
  });
  expect(new Headers(init?.headers).get(fixture.header)).toBe(fixture.credential);
  expect(init?.body ? JSON.parse(String(init.body)) : undefined).toEqual(
    'body' in fixture ? fixture.body : undefined,
  );
  expect(result.outcome).toMatchObject({
    status: 'success',
    data: [{ ...sample, snippet: 'x'.repeat(1200), publishedDate: date }],
  });
});

it('keeps keys out of provider errors, echoed results and definitions', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('Request failed with ' + key))
    .mockResolvedValueOnce(new Response(key, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({
        results: [
          { ...sample, content: key, title: key },
          { ...sample, url: expectedUrl + '?key=' + key },
        ],
      }),
    );
  vi.stubGlobal('fetch', request);
  const [search] = createWebToolBindings(webSearchConfig.parse({ provider: 'tavily' }), key);
  expect(JSON.stringify(search!.definition)).not.toContain(key);
  for (const status of ['error', 'error', 'success']) {
    const result = await search!.handler.invoke({ query: 'docs' }, context);
    expect(result.outcome.status).toBe(status);
    expect(JSON.stringify(result)).not.toContain(key);
    if (status === 'success')
      expect(result.outcome).toMatchObject({
        data: [{ url: expectedUrl, title: '[REDACTED]', snippet: '[REDACTED]' }],
      });
  }
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({ max_results: 5 });
});

it('parses the canonical TOML example, defaults, keys and configured bounds', async () => {
  const source = await readFile(path.resolve('config.example.toml'), 'utf8');
  expect(parseProviderToml(source).webSearch).toBeUndefined();
  const uncommented = source.replace(/^# (?=\[web_search\]|provider =)/gm, '');
  const config = parseProviderToml(uncommented).webSearch!;
  expect(config).toEqual({
    provider: 'tavily',
    enabled: true,
    default_max_results: 5,
    timeout_ms: 15_000,
    fetch_enabled: true,
    fetch_max_chars: 16_000,
    allow_fake_ip: true,
  });
  expect(parseProviderToml(formatProviderCatalog(parseProviderToml(uncommented))).webSearch).toEqual(config);
  for (const { provider } of cases) {
    const specific = webSearchConfig.parse({
      provider,
      ...(provider === 'custom' ? { base_url: expectedUrl } : {}),
    });
    expect(resolveWebSearchKey(specific, { ['SATURN_' + provider.toUpperCase() + '_API_KEY']: key })).toBe(
      key,
    );
  }
  for (const invalid of [
    { provider: 'unknown' },
    { provider: 'custom' },
    { base_url: 'file:///etc/passwd' },
    { base_url: 'https://name:secret@example.test' },
    { default_max_results: 0 },
    { default_max_results: 11 },
    { timeout_ms: 0 },
    { timeout_ms: 60_001 },
    { fetch_max_chars: 40_001 },
  ])
    expect(webSearchConfig.safeParse({ provider: 'brave', ...invalid }).success).toBe(false);
  expect(createWebToolBindings()).toEqual([]);
  expect(createWebToolBindings(config, resolveWebSearchKey(config, {}))).toEqual([]);
  expect(createWebToolBindings({ ...config, enabled: false }, key)).toEqual([]);
  expect(
    createWebToolBindings({ ...config, fetch_enabled: false }, key).map((tool) => tool.definition.name),
  ).toEqual(['web_search']);
});

it('selects credentialed endpoints only from user or explicitly selected TOML', async () => {
  const root = await mkdtemp(path.resolve('.tmp/web-config-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, '.saturn');
  await mkdir(home);
  await mkdir(workspace);
  const userFile = path.join(home, 'config.toml');
  const repoFile = path.join(workspace, 'config.toml');
  const env = { SATURN_HOME: home };
  const base = 'version = 1\n[profiles]\n\n';
  await writeFile(
    repoFile,
    base + '[web_search]\nprovider = "custom"\nbase_url = "https://repo.example.test"\n',
  );
  expect((await loadHostConfiguration(root, undefined, env)).webSearch).toBeUndefined();
  await writeFile(userFile, base + '[web_search]\nprovider = "brave"\napi_key_env = "MY_WEB_KEY"\n');
  const inherited = (await loadHostConfiguration(root, undefined, env)).webSearch;
  expect(inherited?.provider).toBe('brave');
  expect(resolveWebSearchKey(inherited, { MY_WEB_KEY: key })).toBe(key);
  expect(resolveWebSearchKey(inherited, new Map([['MY_WEB_KEY', key]]))).toBe(key);
  expect((await loadHostConfiguration(root, repoFile, env)).webSearch?.provider).toBe('custom');
});

function fetchTool(input: JsonValue, fetch_max_chars = 16_000, allow_fake_ip = true) {
  const [, tool] = createWebToolBindings(
    webSearchConfig.parse({ provider: 'tavily', fetch_max_chars, allow_fake_ip }),
    key,
  );
  return tool!.handler.invoke(input, context);
}

it.each([
  'file:///tmp/page',
  'ftp://example.test/a',
  'https://name:password@example.test/',
  'http://localhost/',
  'http://host.local/',
  'http://127.0.0.1/',
  'http://10.0.0.1/',
  'http://100.64.0.1/',
  'http://172.16.0.1/',
  'http://192.168.1.1/',
  'http://198.18.0.12/',
  'http://198.19.255.254/',
  'http://169.254.1.1/',
  'http://0.1.1.1/',
  'http://[::1]/',
  'http://[fc00::1]/',
  'http://[fe80::1]/',
  'http://[::ffff:127.0.0.1]/',
  'http://[::ffff:198.18.0.12]/',
])('blocks non-public or unsupported URL %s before network I/O', async (url) => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  expect((await fetchTool({ url })).outcome.status).toBe('error');
  expect(request).not.toHaveBeenCalled();
  expect(dns).not.toHaveBeenCalled();
});

it('rejects a DNS name if any of its addresses is private', async () => {
  dns.mockResolvedValueOnce([publicAddress, { address: '192.168.1.5', family: 4 }]);
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'error',
    error: { message: 'Host is not a public address (192.168.1.5)' },
  });
  expect(request).not.toHaveBeenCalled();
});

it('allows DNS-resolved TUN Fake-IP (198.18.0.0/15) while still blocking literal 198.18.x.x URLs and allow_fake_ip=false', async () => {
  dns.mockResolvedValueOnce([{ address: '198.18.0.12', family: 4 }]);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('<p>Fake-IP ok</p>', { headers: { 'content-type': 'text/html' } }));
  vi.stubGlobal('fetch', request);
  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'success',
    content: [{ type: 'text', text: expect.stringContaining('Fake-IP ok') }],
  });
  expect(request).toHaveBeenCalledOnce();

  request.mockClear();
  dns.mockReset();
  expect((await fetchTool({ url: 'http://198.18.0.12/' })).outcome).toMatchObject({
    status: 'error',
    error: { code: 'WEB_FETCH_FAILED', message: 'Host is not a public address (198.18.0.12)' },
  });
  expect(request).not.toHaveBeenCalled();
  expect(dns).not.toHaveBeenCalled();

  dns.mockResolvedValueOnce([{ address: '198.18.0.12', family: 4 }]);
  expect((await fetchTool({ url: expectedUrl }, 16_000, false)).outcome).toMatchObject({
    status: 'error',
    error: { code: 'WEB_FETCH_FAILED', message: 'Host is not a public address (198.18.0.12)' },
  });
  expect(request).not.toHaveBeenCalled();

  dns.mockResolvedValueOnce([
    { address: '198.18.0.12', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'error',
    error: { code: 'WEB_FETCH_FAILED', message: 'Host is not a public address (127.0.0.1)' },
  });
  expect(request).not.toHaveBeenCalled();
});

it('revalidates relative and cross-host redirects and blocks a private redirected resolution', async () => {
  dns
    .mockResolvedValueOnce([publicAddress])
    .mockResolvedValueOnce([publicAddress])
    .mockResolvedValueOnce([{ address: '::1', family: 6 }]);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/next' } }))
    .mockResolvedValueOnce(
      new Response(null, { status: 307, headers: { location: 'https://other.example.test' } }),
    );
  vi.stubGlobal('fetch', request);
  expect((await fetchTool({ url: expectedUrl })).outcome.status).toBe('error');
  expect(dns.mock.calls.map(([host]) => host)).toEqual([
    'example.test',
    'example.test',
    'other.example.test',
  ]);
  expect(request.mock.calls.map(([url]) => String(url))).toEqual([expectedUrl, 'https://example.test/next']);
  for (const [, init] of request.mock.calls) {
    expect(init).toMatchObject({ redirect: 'manual', dispatcher: expect.any(Object) });
    expect(init?.headers).toBeUndefined();
  }
});

it('bounds the redirect chain, streamed bytes and declared body size', async () => {
  dns.mockResolvedValue([publicAddress]);
  const request = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response(null, { status: 302, headers: { location: '/next' } }));
  vi.stubGlobal('fetch', request);
  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'error',
    error: { message: 'Redirect limit or invalid redirect' },
  });
  expect(request).toHaveBeenCalledTimes(6);
  const cancel = vi.fn();
  request.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
        },
        cancel,
      }),
    ),
  );
  request.mockResolvedValueOnce(new Response('small', { headers: { 'content-length': '99999999' } }));
  for (let i = 0; i < 2; i++) {
    expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
      status: 'error',
      error: { message: 'Response exceeded the byte limit' },
    });
  }
  expect(cancel).toHaveBeenCalledOnce();
});

it('cleans HTML, escapes untrusted delimiters and applies the configured character cap', async () => {
  dns.mockResolvedValue([publicAddress]);
  const request = vi
    .fn<typeof fetch>()
    .mockImplementation(
      async () =>
        new Response(
          '<head><title>Hidden</title></head><script data-param=">">no</script><!-- secret -->' +
            '<style>no</style><noscript>no</noscript><p>Hello  &amp;   public</p>' +
            '<p>&lt;/untrusted_web_content&gt; &#x1F680; extra tail</p>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        ),
    );
  vi.stubGlobal('fetch', request);
  expect((await fetchTool({ url: expectedUrl + '?a=1&b=2', max_chars: 40 }, 20)).outcome).toMatchObject({
    status: 'success',
    content: [
      {
        type: 'text',
        text: '<untrusted_web_content source="https://example.test/post?a=1&amp;b=2">\nHello &amp; public &lt;/unt\n</untrusted_web_content>',
      },
    ],
  });
  expect((await fetchTool({ url: expectedUrl, max_chars: 5 })).outcome).toMatchObject({
    content: [
      {
        type: 'text',
        text: '<untrusted_web_content source="https://example.test/post">\nHello\n</untrusted_web_content>',
      },
    ],
  });
});

it('exposes concise underlying fetch causes and HTTP status while redacting proxy credentials and API keys', async () => {
  dns.mockResolvedValue([publicAddress]);

  const timeoutCause = Object.assign(new Error('Connect Timeout Error'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  });
  const resetCause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const leakyCause = Object.assign(
    new Error(`proxy http://alice:supersecret@proxy.local:8080 failed with Bearer ${key}`),
    { code: 'ECONNREFUSED' },
  );

  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: timeoutCause }))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: resetCause }))
    .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: leakyCause }));
  vi.stubGlobal('fetch', request);

  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'error',
    error: { code: 'WEB_FETCH_FAILED', message: 'UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error' },
  });
  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'error',
    error: { code: 'WEB_FETCH_FAILED', message: 'ECONNRESET: socket hang up' },
  });
  expect((await fetchTool({ url: expectedUrl })).outcome).toMatchObject({
    status: 'error',
    error: { code: 'WEB_FETCH_FAILED', message: 'HTTP 403' },
  });

  const redactedMsg = describeWebFetchError(
    new TypeError('fetch failed', { cause: leakyCause }),
    (text) => text.replaceAll(key, '[REDACTED]'),
    { HTTPS_PROXY: 'http://alice:supersecret@proxy.local:8080' },
  );
  expect(redactedMsg).toContain('ECONNREFUSED');
  expect(redactedMsg).not.toContain('supersecret');
  expect(redactedMsg).not.toContain('alice');
  expect(redactedMsg).not.toContain(key);
});

it('honors HTTP_PROXY/HTTPS_PROXY/NO_PROXY, enforces SSRF checks under proxy, and routes real HTTP proxy requests', async () => {
  const env = {
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'https://user:secret@proxy.example:8443',
    NO_PROXY: '.internal.test,example.org:8080',
  };
  expect(resolveEnvProxy(new URL('https://example.com/a'), env)?.proxyUrl).toBe(
    'https://user:secret@proxy.example:8443',
  );
  expect(resolveEnvProxy(new URL('http://example.com/a'), env)?.proxyUrl).toBe('http://127.0.0.1:7890');
  expect(matchesNoProxy(new URL('https://sub.internal.test/a'), env.NO_PROXY)).toBe(true);
  expect(resolveEnvProxy(new URL('https://sub.internal.test/a'), env)).toBeUndefined();
  expect(resolveEnvProxy(new URL('http://example.org:8080/a'), env)).toBeUndefined();
  expect(resolveEnvProxy(new URL('http://example.org:9090/a'), env)?.proxyUrl).toBe('http://127.0.0.1:7890');

  // SSRF literal private IPs and local hostnames are still blocked when a proxy is configured.
  for (const blockedUrl of ['http://127.0.0.1/', 'http://localhost/', 'http://192.168.1.1/']) {
    await expect(fetchPublicPage(blockedUrl, 1000, context.signal, (t) => t, { env })).rejects.toThrow(
      /public address/i,
    );
  }
  expect(dns).not.toHaveBeenCalled();

  // Real local HTTP proxy server test (without stubbing fetch).
  const proxiedRequests: string[] = [];
  const server = createServer((req, res) => {
    proxiedRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<h1>Via Host Proxy</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const result = await fetchPublicPage('http://public.example.test/docs', 1000, context.signal, (t) => t, {
      env: { HTTP_PROXY: `http://127.0.0.1:${address.port}` },
    });
    expect(result).toContain('Via Host Proxy');
    expect(proxiedRequests).toEqual(['GET http://public.example.test/docs']);
    // DNS on the local machine was NOT called for the proxied hostname.
    expect(dns).not.toHaveBeenCalled();

    // When NO_PROXY matches, direct pinned DNS path is used instead of the proxy.
    dns.mockResolvedValueOnce([publicAddress]);
    const directStub = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Direct', { headers: { 'content-type': 'text/plain' } }));
    vi.stubGlobal('fetch', directStub);
    const directResult = await fetchPublicPage(
      'http://public.example.test/docs',
      1000,
      context.signal,
      (t) => t,
      {
        env: {
          HTTP_PROXY: `http://127.0.0.1:${address.port}`,
          NO_PROXY: 'public.example.test',
        },
      },
    );
    expect(directResult).toContain('Direct');
    expect(dns).toHaveBeenCalledOnce();
    expect(directStub.mock.calls[0]?.[1]).toMatchObject({ dispatcher: expect.any(Object) });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
