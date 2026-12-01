import { askChoice, terminalPrompt, type AuthPrompt } from './menu.js';
import { text as readText } from 'node:stream/consumers';
import { enrichPrices, modelAlias } from './provider-pricing.js';
import { chooseFromPages, chooseManyFromPages, type ChoiceItem } from './choice-menu.js';
import { formatTokenCompact } from './usage.js';
import { parseArgs } from 'node:util';
import {
  geminiModelPath,
  normalizeProviderBaseUrl,
  normalizeProviderProtocol,
  openCodeClientHeaders,
  providerIdSchema,
  credentialRefSchema,
  resolveCredentialMap,
  providerPresets,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import {
  chooseDefault,
  configuredEndpoint,
  listProviderLogins,
  removeProviderLogin,
  saveProviderLogin,
} from './auth-config.js';
import { AuthError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';
import {
  inferProviderProtocol,
  probeProviderEndpoint,
  supportsTextModel,
  type DiscoveredModel,
} from './provider-discovery.js';

interface ProviderOptions {
  readonly prices?: typeof enrichPrices;
  readonly testModel?: typeof testModel;
  readonly env?: NodeJS.ProcessEnv;
  readonly root?: string;
  readonly probe?: typeof probeProviderEndpoint;
  readonly prompt?: AuthPrompt;
  readonly writeLine?: (line: string) => void;
}

function providerId(value: string | undefined): string {
  const parsed = providerIdSchema.safeParse(value);
  if (!parsed.success)
    throw new AuthError('请选择有效的服务商编号，或提供由字母、数字、连字符组成的名称。', 'USAGE');
  return parsed.data;
}

function parseProviderArgs(args: string[]) {
  const [action = 'list', ...rest] = args;
  try {
    if (['help', '--help', '-h'].includes(action) && !rest.length) return { action: 'help' } as const;
    if (action === 'list' && !rest.length) return { action } as const;
    if ((action === 'test' || action === 'use') && rest.length <= 1)
      return { action, profile: rest[0] } as const;
    if (action === 'remove') {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { 'keep-config': { type: 'boolean' } },
      });
      if (positionals.length === 1)
        return { action, id: positionals[0]!, keep: !!values['keep-config'] } as const;
    }
    if (action === 'add') {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          provider: { type: 'string' },
          'base-url': { type: 'string' },
          'credential-ref': { type: 'string' },
          'api-key-stdin': { type: 'boolean' },
          'api-key': { type: 'string' },
          protocol: { type: 'string' },
          models: { type: 'string' },
          default: { type: 'string' },
          'no-probe': { type: 'boolean' },
        },
      });
      if (
        positionals.length <= 1 &&
        (!positionals[0] || !values.provider || positionals[0] === values.provider)
      )
        return { action, id: values.provider ?? positionals[0], values } as const;
    }
  } catch {
    // parseArgs errors can quote arguments, including a mistyped credential flag.
  }
  throw new AuthError(
    ['add', 'use', 'test', 'remove', 'list'].includes(action)
      ? `参数无法识别。运行 saturn provider ${action} --help 查看用法。`
      : '参数无法识别。运行 saturn provider --help 查看用法。',
    'USAGE',
  );
}

export async function runProviderCommand(args: string[], options: ProviderOptions = {}): Promise<void> {
  const json = args.includes('--json');
  args = args.filter((arg) => arg !== '--json');
  const env = options.env ?? process.env;
  const root = options.root ?? process.cwd();
  const print = options.writeLine ?? ((value: string) => process.stdout.write(value + '\n'));
  const result = (value: unknown, message: string) =>
    print(json ? JSON.stringify({ ok: true, result: value }) : message);
  const progress = json ? () => {} : print;
  const interactive =
    !json && (options.prompt || (process.stdin.isTTY && process.stdout.isTTY && !args.includes('--api-key')));
  const prompt = interactive ? (options.prompt ?? terminalPrompt(process.stdin, process.stdout)) : undefined;
  try {
    const profiles = () => listProviderLogins(env, root);
    const describe = (p: Awaited<ReturnType<typeof profiles>>[number]) =>
      [p.profile, p.selected ? '当前默认' : '', p.configured ? '已配置' : '缺少密钥']
        .filter(Boolean)
        .join(' · ');
    if (!args.length && prompt) {
      const items = await profiles();
      print(items.map(describe).join('\n') || '还没有 AI 服务。');
      const actions = ['add', 'test', 'use', 'edit', 'remove', 'back'];
      const action =
        actions[
          await askChoice(prompt, print, '管理 AI 服务', [
            '添加服务',
            '测试模型',
            '更换默认模型',
            '修改服务',
            '删除服务',
            '返回',
          ])
        ]!;
      if (action === 'back') return;
      args = [action === 'edit' ? 'add' : action];
      if (action === 'edit' || action === 'remove') {
        const ids = [...new Set(items.filter((p) => p.removable).map((p) => p.id))];
        const selected = ids[await askChoice(prompt, print, '选择服务', ids)]!;
        if (
          action === 'remove' &&
          (await prompt.question('确认删除 ' + selected + '？输入 y 确认：')).toLowerCase() !== 'y'
        )
          return;
        args.push(selected);
      }
    }
    const command = parseProviderArgs(args);
    switch (command.action) {
      case 'help':
        return result({ help: topicHelp('provider') }, topicHelp('provider'));
      case 'list': {
        const items = await profiles();
        return result(
          items,
          items.map(describe).join('\n') || '还没有 AI 服务。运行 saturn provider add 开始设置。',
        );
      }
      case 'use':
      case 'test': {
        let profile = command.profile;
        if (!profile) {
          if (!prompt)
            throw new AuthError(
              `请指定模型。运行 saturn provider ${command.action} --help 查看用法。`,
              'USAGE',
            );
          const items = (await profiles()).filter((p) => p.configured && supportsTextModel({ id: p.model }));
          const index = await chooseFromPages(
            prompt,
            print,
            'Model',
            items.map((item) => ({
              label: item.profile,
              ...(item.selected ? { detail: '当前默认' } : {}),
            })),
          );
          profile = items[index]!.profile;
        }
        if (command.action === 'use') {
          await chooseDefault(profile, root, env);
          return result({ profile }, '已设置默认模型。');
        }
        const entry = await configuredEndpoint(profile, root, env);
        await (options.testModel ?? testModel)(entry.baseUrl, entry.key, entry.model, entry.protocol);
        return result({ profile, tested: true }, '模型连接测试通过。');
      }
      case 'remove':
        await removeProviderLogin(providerId(command.id), command.keep, env);
        return result({ provider: command.id }, command.keep ? '已移除密钥。' : '已删除服务。');
      case 'add': {
        const added = await login(
          command,
          env,
          root,
          progress,
          prompt,
          options.probe ?? probeProviderEndpoint,
          options.prices ?? enrichPrices,
        );
        return result(added, '已保存 AI 服务。');
      }
    }
  } finally {
    prompt?.close();
  }
}

function modelTestRequest(
  protocol: ProviderProtocol,
  key: string,
  model: string,
): { path: string; headers: Record<string, string>; body: object } {
  const prompt = 'Reply OK.';
  const messages = [{ role: 'user', content: prompt }];
  const bearer = { Authorization: 'Bearer ' + key };
  switch (protocol) {
    case 'openai-responses':
      return {
        path: '/responses',
        headers: bearer,
        body: { model, input: prompt, max_output_tokens: 32, store: false },
      };
    case 'openai-chat':
      return { path: '/chat/completions', headers: bearer, body: { model, messages, max_tokens: 32 } };
    case 'anthropic':
      return {
        path: '/messages',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: { model, messages, max_tokens: 32 },
      };
    case 'gemini': {
      const path = geminiModelPath(model);
      if (!path) throw new AuthError('请提供有效的 Gemini 模型名称。', 'USAGE');
      return {
        path: '/' + path + ':generateContent',
        headers: { 'x-goog-api-key': key },
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 64 },
        },
      };
    }
  }
}

function hasReply(protocol: ProviderProtocol, value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const body = value as Record<string, unknown>;
  const text = (part: unknown) => typeof part === 'string' && Boolean(part.trim());
  switch (protocol) {
    case 'openai-responses':
      return (
        (body.status === 'completed' || body.status === 'incomplete') &&
        Array.isArray(body.output) &&
        body.output.some(
          (item) =>
            item?.type === 'message' &&
            Array.isArray(item.content) &&
            item.content.some(
              (part: { type?: string; text?: unknown } | null) =>
                part?.type === 'output_text' && text(part.text),
            ),
        )
      );
    case 'openai-chat':
      return Array.isArray(body.choices) && body.choices.some((choice) => text(choice?.message?.content));
    case 'anthropic':
      return (
        Array.isArray(body.content) && body.content.some((part) => part?.type === 'text' && text(part.text))
      );
    case 'gemini':
      return (
        Array.isArray(body.candidates) &&
        body.candidates.some(
          (candidate) =>
            Array.isArray(candidate?.content?.parts) &&
            candidate.content.parts.some(
              (part: { thought?: boolean; text?: unknown } | null) =>
                part?.thought !== true && text(part?.text),
            ),
        )
      );
  }
}

export async function testModel(
  baseUrl: string,
  key: string,
  model: string,
  protocol: ProviderProtocol = 'openai-responses',
) {
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  if (!endpoint) throw new AuthError('EndPoint 需要完整的 HTTP 或 HTTPS URL。', 'USAGE');
  const { path, headers, body } = modelTestRequest(protocol, key, model);
  let response: Response;
  try {
    response = await fetch(endpoint + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        ...headers,
        ...(new URL(endpoint).origin === 'https://opencode.ai' ? openCodeClientHeaders : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AuthError('服务连接超时或地址不可达，请检查地址后重试。');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw new AuthError('密钥无效或没有使用此模型的权限。');
    if (response.status === 429) throw new AuthError('服务限流或额度不足，请稍后重试。');
    throw new AuthError('模型测试失败，请检查所选模型与服务地址。');
  }
  if (!hasReply(protocol, await response.json().catch(() => null)))
    throw new AuthError('模型没有返回有效的对话响应，请更换模型或检查服务地址。');
}

function parseProtocol(value: string): ProviderProtocol {
  const protocol = normalizeProviderProtocol(value);
  if (!protocol) throw new AuthError('Choose one of the supported provider protocols.', 'USAGE');
  return protocol;
}

function selection(value: string): string[] {
  return [...new Set(value.split(',').map((part) => part.trim()))];
}

async function login(
  command: Extract<ReturnType<typeof parseProviderArgs>, { action: 'add' }>,
  env: NodeJS.ProcessEnv,
  root: string,
  line: (value: string) => void,
  prompt: AuthPrompt | undefined,
  probe: typeof probeProviderEndpoint,
  prices: typeof enrichPrices,
) {
  const flags = command.values;
  let requestedId = command.id;
  if (requestedId === undefined && prompt) {
    requestedId =
      providerPresets[
        await askChoice(
          prompt,
          line,
          'Provider',
          providerPresets.map((preset) => preset.label),
        )
      ]!.id;
  }
  const custom = requestedId === 'custom';
  if (prompt && custom) {
    const used = new Set((await listProviderLogins(env, root)).map((p) => p.id));
    let n = 1;
    while (used.has('custom-' + n)) n++;
    requestedId = 'custom-' + n;
  }
  const id = providerId(requestedId);
  const preset = providerPresets.find((item) => item.id === id);
  const defaultUrl = preset?.defaultBaseUrl;
  const rawUrl =
    flags['base-url'] ?? defaultUrl ?? (prompt ? await prompt.question('EndPoint: ') : undefined);
  const baseUrl = rawUrl && normalizeProviderBaseUrl(rawUrl);
  if (!baseUrl) throw new AuthError('EndPoint 需要完整的 HTTP 或 HTTPS URL。', 'USAGE');
  const protocols = ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const;
  const explicitProtocol =
    flags.protocol !== undefined
      ? parseProtocol(flags.protocol)
      : custom && prompt
        ? protocols[
            await askChoice(prompt, line, 'Protocol', ['openai-chat (推荐)', ...protocols.slice(1)], 0)
          ]
        : undefined;
  if (flags['api-key-stdin'] && (flags['api-key'] !== undefined || process.stdin.isTTY))
    throw new AuthError('请通过管道提供密钥。', 'USAGE');
  const openCodeModelsUrl = baseUrl === defaultUrl ? preset?.openCodeModelsUrl : undefined;
  const defaultReference =
    openCodeModelsUrl && preset && !flags['api-key-stdin'] && flags['api-key'] === undefined
      ? preset.defaultEnvKey
      : undefined;
  const presetKey =
    !flags['credential-ref'] && defaultReference
      ? (await resolveCredentialMap(root, env)).values.get(defaultReference)
      : undefined;
  const reference = flags['credential-ref'] ?? (presetKey ? 'env:' + defaultReference : undefined);
  if (
    reference &&
    (!credentialRefSchema.safeParse(reference).success ||
      flags['api-key-stdin'] ||
      flags['api-key'] !== undefined)
  )
    throw new AuthError('请使用一个 env:变量名 引用密钥。', 'USAGE');
  const configuredKey =
    presetKey ??
    (reference ? (await resolveCredentialMap(root, env)).values.get(reference.slice(4)) : undefined);
  if (reference && !configuredKey) throw new AuthError('指定的环境变量没有密钥。');
  const apiKey =
    configuredKey ??
    (flags['api-key-stdin'] ? (await readText(process.stdin)).trimEnd() : flags['api-key']) ??
    (prompt ? await prompt.question('API Key: ', true) : undefined);
  if (!apiKey?.trim() || apiKey !== apiKey.trim() || /[\u0000-\u001f\u007f]/.test(apiKey))
    throw new AuthError('请输入一行有效的 API Key。', 'USAGE');
  if (id.includes(apiKey) || baseUrl.includes(apiKey) || decodeURI(baseUrl).includes(apiKey))
    throw new AuthError('请只在密钥输入框中填写 API Key。', 'USAGE');

  const preferredProtocol =
    explicitProtocol ??
    (custom ? 'openai-chat' : baseUrl === defaultUrl ? preset?.defaultProtocol : undefined) ??
    inferProviderProtocol(baseUrl);
  let protocol = preferredProtocol;
  let discovered: readonly DiscoveredModel[] = [];
  if (
    !flags['no-probe'] &&
    (openCodeModelsUrl || (flags.models === undefined && flags.default === undefined))
  ) {
    line('读取模型…');
    const result = await probe(baseUrl, apiKey, { preferredProtocol });
    const candidates = result.models.filter((model) => (id + '/' + model.id).length <= 200);
    discovered = openCodeModelsUrl ? candidates : await prices(baseUrl, candidates);
    protocol = explicitProtocol ?? result.protocol;
    if (result.warning) line('无法完全确认服务能力，请确认服务地址和模型权限。');
  }

  const candidates = discovered.filter(supportsTextModel);
  const knownModel = new Map(discovered.map((model) => [model.id, model]));
  const requestedDefault =
    flags.default !== undefined && !knownModel.has(flags.default) && flags.default.startsWith(`${id}/`)
      ? flags.default.slice(id.length + 1)
      : flags.default;
  let models: string[];
  let chosen: string | undefined;
  if (flags.models !== undefined) models = selection(flags.models);
  else if (requestedDefault !== undefined) models = [requestedDefault];
  else if (prompt && candidates.length) {
    const selected = await chooseManyFromPages(prompt, line, modelPickerTitle, candidates.map(modelChoice));
    models = selected.map((index) => candidates[index]!.id);
    chosen = models[0];
  } else if (prompt) {
    line(discovered.length ? '模型列表中没有可选的对话模型。' : '未能获取模型列表。');
    models = selection(await prompt.question('Model ID: '));
  } else models = candidates.length === 1 ? [candidates[0]!.id] : [];
  if (
    !models.length ||
    models.some(
      (model) =>
        !model ||
        `${id}/${model}`.length > 200 ||
        ((knownModel.get(model)?.protocol ?? protocol) === 'gemini' && !geminiModelPath(model)) ||
        /[\u0000-\u001f\u007f-\u009f]/.test(model) ||
        model.includes(apiKey),
    )
  )
    throw new AuthError('请指定有效的模型名称。', 'USAGE');

  const selectable = models.filter((model) => supportsTextModel(knownModel.get(model) ?? { id: model }));
  const choicesFor = (items: readonly string[]) =>
    items.map((model) => modelChoice(knownModel.get(model) ?? { id: model }));
  const defaultSelection =
    (flags.models !== undefined ? flags.default : requestedDefault) ??
    chosen ??
    (prompt && selectable.length > 1
      ? selectable[await chooseFromPages(prompt, line, modelPickerTitle, choicesFor(selectable))]
      : prompt
        ? selectable[0]
        : undefined);
  const defaultModel =
    defaultSelection === undefined || models.includes(defaultSelection)
      ? defaultSelection
      : defaultSelection.startsWith(`${id}/`)
        ? defaultSelection.slice(id.length + 1)
        : defaultSelection;
  if (defaultModel !== undefined && !models.includes(defaultModel))
    throw new AuthError('默认模型必须来自已选择的模型。', 'USAGE');
  if (prompt && (defaultModel === undefined || !selectable.includes(defaultModel)))
    throw new AuthError('请选择可用于对话的默认模型。', 'USAGE');
  await saveProviderLogin(
    {
      providerId: id,
      baseUrl,
      protocol,
      apiKey,
      ...(reference ? { credentialRef: reference } : {}),
      models,
      discovered,
      ...(defaultModel === undefined ? {} : { defaultModel }),
    },
    env,
  );
  return { provider: id, models, tested: false };
}

const modelPickerTitle = 'Model · 上下文 / USD/1M（入/出，≈估算）';

function modelChoice(model: DiscoveredModel): ChoiceItem {
  const shortId = model.id.split('/').at(-1) ?? model.id;
  const { displayName } = model;
  const displayAlias = displayName && modelAlias(displayName);
  const label =
    displayAlias && displayAlias !== modelAlias(model.id) && displayAlias !== modelAlias(shortId)
      ? `${model.id} · ${displayName}`
      : model.id;
  const context = model.contextWindow === undefined ? '—' : formatTokenCompact(model.contextWindow);
  const exactPrice = model.priceSource === 'models.dev' || model.priceSource === 'opencode';
  const cost = model.pricing
    ? `${exactPrice ? '' : '≈'}$${model.pricing.inputPerMillion}/$${model.pricing.outputPerMillion}`
    : '—';
  return {
    label,
    detail: `${context}  ${cost}`,
    ...(model.displayName ? { search: model.displayName } : {}),
  };
}
