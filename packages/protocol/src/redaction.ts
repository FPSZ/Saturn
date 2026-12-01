import { Buffer } from 'node:buffer';

export function redactExportValue(value: unknown, secrets: readonly string[] = []): unknown {
  const orderedSecrets = [
    ...new Set(
      secrets.flatMap((secret) => {
        const trimmed = secret.trim();
        if (!trimmed) return [];
        return [
          secret,
          trimmed,
          encodeURIComponent(Buffer.from(trimmed).toString()),
          JSON.stringify(secret).slice(1, -1),
        ];
      }),
    ),
  ].sort((a, b) => b.length - a.length);

  const redactStr = (text: string): string => {
    let out = text;
    for (const secret of orderedSecrets) {
      out = out.split(secret).join('[REDACTED]');
    }
    return out
      .replace(/(https?:\/\/)([^/@\s]+@)/gi, '$1[REDACTED]@')
      .replace(/\b(Bearer|Basic)\s+[^\s"'`,;]+/gi, '$1 [REDACTED]')
      .replace(/\b(sk-[A-Za-z0-9_-]{12,}|tvly-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,})\b/g, '[REDACTED]');
  };

  const walk = (node: unknown, depth = 0): unknown => {
    if (typeof node === 'string') return redactStr(node);
    if (node === null || typeof node !== 'object') return node;
    if (depth >= 80) return '[TRUNCATED]';
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => [
        redactStr(key),
        /^(?:authorization|proxy-authorization|x-api-key|api[_-]?key|token|secret|password|cookie)$/i.test(
          key,
        )
          ? '[REDACTED]'
          : walk(item, depth + 1),
      ]),
    );
  };

  return walk(value);
}
