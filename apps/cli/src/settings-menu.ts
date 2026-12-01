import { createInterface } from 'node:readline';
import { UsageError } from './cli-diagnostics.js';
import { terminalPrompt, pickAction } from './menu.js';
import { runMcpCommand } from './mcp-cli.js';
import { runProviderCommand } from './provider.js';
import { runConfigCommand } from './config-cli.js';
import { runSkillCommand } from './skill-cli.js';
import { runSandboxCommand } from './sandbox-cli.js';
import { syncUserConfigDefaults } from './user-config.js';

async function field(label: string) {
  const prompt = terminalPrompt(process.stdin, process.stdout);
  try {
    return await prompt.question(label);
  } finally {
    prompt.close();
  }
}

export async function readMcpJsonInput(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const reader = createInterface({ input, output, historySize: 0 });
  reader.on('SIGINT', () => reader.close());
  output.write('JSON（可粘贴多行，完整后按 Enter 提交。单独输入 . 检查未完成的输入）\n');
  let json = '';
  try {
    for await (const line of reader) {
      if (line.trim() === '.') return json;
      json += line + '\n';
      try {
        JSON.parse(json);
        return json;
      } catch {
        // Continue collecting lines until the JSON is complete or submitted.
      }
    }
    throw new UsageError('已取消 MCP 导入。');
  } finally {
    reader.close();
  }
}

export async function manageSettings(group: string, root: string) {
  switch (group) {
    case 'provider':
      return runProviderCommand([], { root });
    case 'config': {
      const choice = await pickAction('Saturn 设置', [
        '查看当前设置',
        '检查设置',
        '管理 AI 服务',
        '修改默认审批设置',
        '返回',
      ]);
      if (choice === 2) return runProviderCommand([], { root });
      if (choice === 3) {
        const mode = await pickAction('工具审批', ['严格审批', '默认审批', '返回']);
        if (mode < 2) {
          const saved = await syncUserConfigDefaults(
            { permissionMode: mode === 0 ? 'strict' : 'default' },
            { workdir: root },
          );
          process.stdout.write(
            saved.workspaceConfigOverrides
              ? '已保存用户设置，此工作区有单独的配置。\n'
              : '已保存默认审批设置。\n',
          );
        }
      } else if (choice < 2) return runConfigCommand([choice === 0 ? 'show' : 'check', '-C', root]);
      return;
    }
    case 'mcp': {
      const choice = await pickAction('外部工具服务', [
        '查看连接状态',
        '添加服务地址',
        '从 JSON 导入服务',
        '移除服务',
        '返回',
      ]);
      if (choice === 0) return runMcpCommand(['list'], root);
      if (choice === 4) return;
      const name = await field('服务名称：');
      if (choice === 3) {
        if ((await field('确认移除？输入 y 确认：')).toLowerCase() === 'y')
          await runMcpCommand(['remove', name], root);
        return;
      }
      if (choice === 1) {
        const address = await field('EndPoint: ');
        return runMcpCommand(['add', name, '--transport', 'http', address], root);
      }
      const json = await readMcpJsonInput(process.stdin, process.stdout);
      return runMcpCommand(['add-json', name, json], root);
    }
    case 'skill': {
      const choice = await pickAction('技能', ['已安装的技能', '添加本地技能', '移除技能', '返回']);
      if (choice === 0) return runSkillCommand(['list'], root);
      if (choice === 1) return runSkillCommand(['add', await field('技能目录：')], root);
      if (choice === 2) {
        const name = await field('技能名称：');
        if ((await field('确认移除？输入 y 确认：')).toLowerCase() === 'y')
          await runSkillCommand(['remove', name], root);
      }
      return;
    }
    case 'sandbox':
      return runSandboxCommand(['list'], root);
  }
}
