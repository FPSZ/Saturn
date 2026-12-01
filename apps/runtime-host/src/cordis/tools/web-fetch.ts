import { lookup } from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { aborted } from 'node:util';

const originalFetch = globalThis.fetch;

const maxResponseBytes = 2 * 1024 * 1024;
const maxRedirects = 5;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');
const fakeIp = new BlockList();
fakeIp.addSubnet('198.18.0.0', 15, 'ipv4');
// Reject non-global IPv6 addresses plus transition ranges that embed IPv4 destinations.
for (const [address, prefix] of [
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const)
  blocked.addSubnet(address, prefix, 'ipv6');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
globalIPv6.addSubnet('::ffff:0:0', 96, 'ipv6');

function isBlockedAddress(entry: LookupAddress, literalIp: boolean, allowFakeIp: boolean): boolean {
  if (entry.family === 4) {
    return (
      blocked.check(entry.address, 'ipv4') ||
      ((literalIp || !allowFakeIp) && fakeIp.check(entry.address, 'ipv4'))
    );
  }
  if (
    entry.family !== 6 ||
    !globalIPv6.check(entry.address, 'ipv6') ||
    blocked.check(entry.address, 'ipv6')
  ) {
    return true;
  }
  return (literalIp || !allowFakeIp) && fakeIp.check(entry.address, 'ipv6');
}

export class WebFetchError extends Error {}

export async function readWebResponse(response: Response, maxBytes: number): Promise<string> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new WebFetchError('Response exceeded the byte limit');
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return parts.join('') + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new WebFetchError('Response exceeded the byte limit');
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}

function validatePublicUrl(url: URL): { hostname: string; family: number; literalIp: boolean } {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new WebFetchError('Expected a public HTTP or HTTPS URL without credentials');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(hostname);
  const literalIp = family !== 0;
  if (literalIp) {
    if (isBlockedAddress({ address: hostname, family }, true, false)) {
      throw new WebFetchError(`Host is not a public address (${hostname})`);
    }
  } else if (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal)$/i.test(hostname)) {
    throw new WebFetchError('Host is not a public address');
  }
  return { hostname, family, literalIp };
}

async function publicAddresses(
  url: URL,
  signal: AbortSignal,
  allowFakeIp: boolean,
): Promise<LookupAddress[]> {
  const { hostname, family, literalIp } = validatePublicUrl(url);
  signal.throwIfAborted();
  const pending = literalIp ? undefined : lookup(hostname, { all: true });
  const addresses = pending
    ? await Promise.race([pending, aborted(signal, pending).then(() => signal.throwIfAborted())])
    : [{ address: hostname, family }];
  signal.throwIfAborted();
  if (!addresses?.length) throw new WebFetchError('Host is not a public address');
  const rejected = addresses.find((entry) => isBlockedAddress(entry, literalIp, allowFakeIp));
  if (rejected) throw new WebFetchError(`Host is not a public address (${rejected.address})`);
  return addresses;
}

export function matchesNoProxy(url: URL, noProxy?: string): boolean {
  if (!noProxy?.trim()) return false;
  const targetHost = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  const targetPort = url.port || (url.protocol === 'https:' ? '443' : '80');
  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let hostPattern = entry;
    let portPattern: string | undefined;
    if (entry.startsWith('[')) {
      const closeBracket = entry.indexOf(']');
      if (closeBracket > 0) {
        hostPattern = entry.slice(1, closeBracket);
        if (entry[closeBracket + 1] === ':') portPattern = entry.slice(closeBracket + 2);
      }
    } else {
      const lastColon = entry.lastIndexOf(':');
      if (lastColon > 0 && !entry.slice(0, lastColon).includes(':')) {
        hostPattern = entry.slice(0, lastColon);
        portPattern = entry.slice(lastColon + 1);
      }
    }
    if (portPattern && portPattern !== targetPort) continue;
    const normalized = hostPattern.replace(/^\./, '').replace(/\.$/, '');
    if (!normalized) continue;
    if (targetHost === normalized || targetHost.endsWith(`.${normalized}`)) return true;
  }
  return false;
}

export interface ResolvedEnvProxy {
  readonly proxyUrl: string;
  readonly httpProxy: string;
  readonly httpsProxy: string;
  readonly noProxy: string;
}

export function resolveEnvProxy(
  url: URL,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedEnvProxy | undefined {
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? '').trim();
  if (matchesNoProxy(url, noProxy)) return undefined;
  const httpProxy = (env.HTTP_PROXY ?? env.http_proxy ?? '').trim();
  const httpsProxy = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim();
  const proxyUrl = url.protocol === 'https:' ? httpsProxy || httpProxy : httpProxy;
  if (!proxyUrl) return undefined;
  const parsed = URL.parse(proxyUrl);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new WebFetchError('Invalid proxy configuration');
  }
  return { proxyUrl, httpProxy, httpsProxy, noProxy };
}

function collectProxySecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy'] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const parsed = URL.parse(raw);
    if (!parsed) continue;
    for (const part of [parsed.username, parsed.password]) {
      if (!part) continue;
      secrets.push(part);
      try {
        const decoded = decodeURIComponent(part);
        if (decoded && decoded !== part) secrets.push(decoded);
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
  }
  return secrets;
}

function sanitizeErrorText(raw: string, redact: (text: string) => string, env: NodeJS.ProcessEnv): string {
  let text = raw;
  for (const secret of collectProxySecrets(env)) {
    if (secret) text = text.replaceAll(secret, '[REDACTED]');
  }
  text = redact(text)
    .replace(/(https?:\/\/)([^/@\s]+@)/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .replace(/\b((?:Proxy-)?Authorization)\s*:\s*[^\r\n,;]+/gi, '$1: [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

export function describeWebFetchError(
  error: unknown,
  redact: (text: string) => string = (text) => text,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (error instanceof WebFetchError) {
    return sanitizeErrorText(error.message, redact, env) || 'Page request failed';
  }
  const seen = new Set<unknown>();
  const chain: { code?: string; name?: string; message?: string }[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    const rec = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    chain.push({
      ...(typeof rec.code === 'string' && rec.code.trim() ? { code: rec.code.trim() } : {}),
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
      ...(typeof rec.message === 'string' && rec.message.trim() ? { message: rec.message.trim() } : {}),
    });
    current = rec.cause;
  }
  if (!chain.length) {
    return typeof error === 'string' && error.trim()
      ? sanitizeErrorText(error, redact, env)
      : 'Page request failed';
  }

  let deepestCode: string | undefined;
  let deepestMessage: string | undefined;
  let timeoutOrAbort: string | undefined;
  for (const node of chain) {
    if (node.code) deepestCode = node.code;
    if (node.message && node.message.toLowerCase() !== 'fetch failed') {
      deepestMessage = node.message;
    }
    if (node.name === 'TimeoutError') timeoutOrAbort = 'Request timed out';
    else if (node.name === 'AbortError' && !timeoutOrAbort) timeoutOrAbort = 'Request aborted';
  }

  if (deepestCode) {
    const cleanMsg = deepestMessage ? sanitizeErrorText(deepestMessage, redact, env) : '';
    if (cleanMsg && !cleanMsg.includes(deepestCode)) {
      return sanitizeErrorText(`${deepestCode}: ${cleanMsg}`, redact, env);
    }
    return sanitizeErrorText(deepestCode, redact, env);
  }
  if (timeoutOrAbort) return timeoutOrAbort;
  if (deepestMessage) return sanitizeErrorText(deepestMessage, redact, env);
  const topMsg = chain[0]?.message;
  return topMsg ? sanitizeErrorText(topMsg, redact, env) : 'Page request failed';
}

interface NativeDispatcher {
  destroy(): Promise<void>;
}

type PinnedLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (error: Error | null, address?: string | LookupAddress[], family?: number) => void,
) => void;

interface NativeDispatcherOptions {
  connect?: { lookup: PinnedLookup };
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

type NativeAgentConstructor = new (options: NativeDispatcherOptions) => NativeDispatcher;

let NativeAgent: NativeAgentConstructor | undefined;
let NativeGlobalKind: string | undefined;

async function ensureNativeDispatcherClass(): Promise<{
  Ctor: NativeAgentConstructor;
  kind: string;
}> {
  if (!NativeAgent || !NativeGlobalKind) {
    // Node 26 lazily initializes its bundled fetch dispatcher. Inspect it once
    // without adding an external undici dependency.
    const dispatcherKey = Symbol.for('undici.globalDispatcher.2');
    const globals = globalThis as Record<symbol, { constructor: NativeAgentConstructor }>;
    if (!globals[dispatcherKey]) await originalFetch('data:,');
    const agent = globals[dispatcherKey]?.constructor;
    if (agent?.name !== 'Agent' && agent?.name !== 'EnvHttpProxyAgent')
      throw new WebFetchError('Direct web connections are unavailable');
    NativeAgent = agent;
    NativeGlobalKind = agent.name;
  }
  return { Ctor: NativeAgent, kind: NativeGlobalKind };
}

async function pinnedDispatcher(addresses: LookupAddress[]): Promise<NativeDispatcher> {
  const { Ctor } = await ensureNativeDispatcherClass();
  return new Ctor({
    connect: {
      lookup(_hostname, options, callback) {
        const candidates = addresses.filter(({ family }) => !options.family || family === options.family);
        const first = candidates[0];
        if (!first) return callback(new Error('No validated address for this address family'));
        if (options.all) return callback(null, candidates);
        callback(null, first.address, first.family);
      },
    },
    httpProxy: '',
    httpsProxy: '',
    noProxy: '*',
  });
}

function incomingHeaders(rawHeaders: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function proxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

async function fetchViaNodeProxy(url: URL, proxyUrlStr: string, signal: AbortSignal): Promise<Response> {
  const proxyUrl = new URL(proxyUrlStr);
  const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
  const proxyAuth = proxyAuthHeader(proxyUrl);
  const requestViaProxy = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest;

  if (url.protocol === 'http:') {
    return new Promise<Response>((resolve, reject) => {
      const req = requestViaProxy(
        {
          hostname: proxyHost,
          port: proxyPort,
          method: 'GET',
          path: url.href,
          headers: {
            host: url.host,
            ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
          },
          signal,
        },
        (res) => {
          const status = res.statusCode ?? 502;
          const headers = incomingHeaders(res.headers);
          if (status === 204 || status === 205 || status === 304) {
            res.resume();
            resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers }));
            return;
          }
          resolve(
            new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
              status,
              statusText: res.statusMessage ?? '',
              headers,
            }),
          );
        },
      );
      req.once('error', reject);
      req.end();
    });
  }

  const targetHost = url.hostname.replace(/^\[|\]$/g, '');
  const targetPort = url.port || '443';
  const targetAuthority = `${url.hostname.includes(':') ? `[${targetHost}]` : targetHost}:${targetPort}`;

  const tunnelSocket = await new Promise<import('node:net').Socket>((resolve, reject) => {
    const connectReq = requestViaProxy({
      hostname: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: targetAuthority,
      headers: {
        host: targetAuthority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
      signal,
    });
    connectReq.once('connect', (res, socket) => {
      if ((res.statusCode ?? 0) !== 200) {
        socket.destroy();
        reject(new WebFetchError(`Proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`));
        return;
      }
      resolve(socket);
    });
    connectReq.once('error', reject);
    connectReq.end();
  });

  const tlsSocket = tlsConnect({
    socket: tunnelSocket,
    servername: targetHost,
  });

  const onAbort = () => {
    tlsSocket.destroy();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      tlsSocket.destroy();
      reject(err);
    };
    tlsSocket.once('error', fail);
    const req = httpsRequest(
      url,
      {
        method: 'GET',
        agent: false,
        createConnection: () => tlsSocket,
        signal,
      },
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        const status = res.statusCode ?? 502;
        const headers = incomingHeaders(res.headers);
        if (status === 204 || status === 205 || status === 304) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
            status,
            statusText: res.statusMessage ?? '',
            headers,
          }),
        );
      },
    );
    req.once('error', fail);
    req.end();
  });
}

const htmlEntities: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

function cleanHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(script|style|noscript|head)\b(?:"[^"]*"|'[^']*'|[^'"<>])*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<\/?[a-z!](?:"[^"]*"|'[^']*'|[^'"<>])*>/gi, ' ')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, name: string) => {
      if (!name.startsWith('#')) return Object.hasOwn(htmlEntities, name) ? htmlEntities[name]! : entity;
      const hex = name[1]?.toLowerCase() === 'x';
      const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : '\uFFFD';
    });
}

export function truncateWebText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function escapeMarkup(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export async function fetchPublicPage(
  input: string,
  maxChars: number,
  signal: AbortSignal,
  redact: (text: string) => string,
  options: { allowFakeIp?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  let url = new URL(input);
  const env = options.env ?? process.env;
  for (let redirects = 0; ; redirects++) {
    url.hash = '';
    const proxy = resolveEnvProxy(url, env);
    let dispatcher: NativeDispatcher | undefined;
    try {
      let response: Response;
      if (proxy) {
        validatePublicUrl(url);
        if (globalThis.fetch === originalFetch) {
          const { Ctor, kind } = await ensureNativeDispatcherClass();
          if (kind === 'EnvHttpProxyAgent') {
            dispatcher = new Ctor({
              ...(proxy.httpProxy ? { httpProxy: proxy.httpProxy } : {}),
              ...(proxy.httpsProxy ? { httpsProxy: proxy.httpsProxy } : {}),
              ...(proxy.noProxy ? { noProxy: proxy.noProxy } : {}),
            });
            const init = { dispatcher, signal, redirect: 'manual' as const };
            response = await fetch(url, init);
          } else {
            response = await fetchViaNodeProxy(url, proxy.proxyUrl, signal);
          }
        } else {
          response = await fetch(url, { signal, redirect: 'manual' });
        }
      } else {
        const addresses = await publicAddresses(url, signal, options.allowFakeIp ?? true);
        dispatcher = await pinnedDispatcher(addresses);
        const init = { dispatcher, signal, redirect: 'manual' as const };
        response = await fetch(url, init);
      }
      if (redirectStatuses.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location || redirects >= maxRedirects)
          throw new WebFetchError('Redirect limit or invalid redirect');
        url = new URL(location, url);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new WebFetchError(`HTTP ${response.status}`);
      }
      const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      if (
        type &&
        !type.startsWith('text/') &&
        !/^application\/(?:json|xml|[\w.+-]+\+(?:json|xml))$/.test(type)
      ) {
        await response.body?.cancel();
        throw new WebFetchError('Page did not return a text response');
      }
      const raw = await readWebResponse(response, maxResponseBytes);
      const text = type === 'text/html' || type === 'application/xhtml+xml' ? cleanHtml(raw) : raw;
      const content = truncateWebText(redact(text.replace(/\s+/g, ' ').trim()), maxChars);
      const source = escapeMarkup(redact(url.href)).replaceAll('"', '&quot;');
      return (
        '<untrusted_web_content source="' +
        source +
        '">\n' +
        escapeMarkup(content) +
        '\n</untrusted_web_content>'
      );
    } finally {
      await dispatcher?.destroy();
    }
  }
}
