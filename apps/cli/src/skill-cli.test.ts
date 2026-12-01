import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addSkillCli, listDiscoveredSkillsCli, removeSkillCli, runSkillCommand } from './skill-cli.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('saturn skill CLI', () => {
  it('adds, lists, and removes local skills across user and project scopes', async () => {
    const root = await makeTempDir('saturn-skill-cli-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const srcSkill = path.join(root, 'source-skill');
    await mkdir(workdir, { recursive: true });
    await mkdir(path.join(srcSkill, 'references'), { recursive: true });
    await writeFile(
      path.join(srcSkill, 'SKILL.md'),
      '\uFEFF---\r\nname: code-audit\r\ndescription: Audit TypeScript packages\r\n... \r\n# Code Audit\r\n',
      'utf8',
    );
    await writeFile(path.join(srcSkill, 'references', 'checklist.md'), '- Check inputs\n', 'utf8');

    const env = { ...process.env, SATURN_HOME: saturnHome };

    // Install into user scope
    const userAdd = await addSkillCli(workdir, srcSkill, { scope: 'user', env });
    expect(userAdd.name).toBe('code-audit');
    expect(userAdd.scope).toBe('user');
    expect(userAdd.path).toBe(path.join(saturnHome, 'skills', 'code-audit'));
    expect(await readFile(path.join(userAdd.path, 'references', 'checklist.md'), 'utf8')).toBe(
      '- Check inputs\n',
    );

    // Duplicate without --force fails
    await expect(addSkillCli(workdir, srcSkill, { scope: 'user', env })).rejects.toThrow('already exists');

    // Install with alias into project scope
    const projAdd = await addSkillCli(workdir, srcSkill, {
      scope: 'project',
      name: 'audit-alias',
      env,
    });
    expect(projAdd.name).toBe('audit-alias');
    expect(projAdd.scope).toBe('project');
    expect(projAdd.path).toBe(path.join(workdir, '.saturn', 'skills', 'audit-alias'));
    expect(await readFile(path.join(projAdd.path, 'SKILL.md'), 'utf8')).toBe(
      '---\r\nname: audit-alias\r\ndescription: Audit TypeScript packages\r\n...\r\n# Code Audit\r\n',
    );

    const listed = await listDiscoveredSkillsCli(workdir, env);
    expect(listed.map((s) => `${s.scope}:${s.name}`)).toEqual(['project:audit-alias', 'user:code-audit']);

    // JSON output via runSkillCommand
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    await runSkillCommand(['list', '--json'], workdir, env);
    const parsed = JSON.parse(stdout) as { ok: boolean; skills: { name: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.skills.map((s) => s.name)).toEqual(['audit-alias', 'code-audit']);

    // Remove project and user skills
    const rmProj = await removeSkillCli(workdir, 'audit-alias', { scope: 'project', env });
    expect(rmProj.scope).toBe('project');
    await expect(access(projAdd.path)).rejects.toThrow();

    const rmUser = await removeSkillCli(workdir, 'code-audit', { env });
    expect(rmUser.scope).toBe('user');
    await expect(access(userAdd.path)).rejects.toThrow();
  });

  it('uses local discovery order for unscoped removal and honors explicit scopes', async () => {
    const root = await makeTempDir('saturn-skill-cli-precedence-');
    const workdir = path.join(root, 'workspace');
    const env = {
      SATURN_HOME: path.join(root, 'custom-saturn'),
      SATURN_AGENTS_HOME: path.join(root, 'custom-agents'),
    };
    const name = 'shared';
    const projectSaturn = path.join(workdir, '.saturn', 'skills', name);
    const projectAgents = path.join(workdir, '.agents', 'skills', name);
    const userSaturn = path.join(env.SATURN_HOME, 'skills', name);
    const userAgents = path.join(env.SATURN_AGENTS_HOME, 'skills', name);

    for (const dir of [projectSaturn, projectAgents, userSaturn, userAgents]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), '# Shared\n\nA reusable skill.');
    }

    expect((await listDiscoveredSkillsCli(workdir, env))[0]?.source).toBe('project:.saturn/skills');
    expect(await removeSkillCli(workdir, name, { env })).toEqual({
      name,
      scope: 'project',
      path: projectSaturn,
    });
    expect((await listDiscoveredSkillsCli(workdir, env))[0]?.source).toBe('project:.agents/skills');
    expect(await removeSkillCli(workdir, name, { env, scope: 'user' })).toEqual({
      name,
      scope: 'user',
      path: userSaturn,
    });
    expect(await removeSkillCli(workdir, name, { env, scope: 'project' })).toEqual({
      name,
      scope: 'project',
      path: projectAgents,
    });
    expect((await listDiscoveredSkillsCli(workdir, env))[0]?.source).toBe('user:.agents/skills');
    await expect(removeSkillCli(workdir, name, { env, scope: 'project' })).rejects.toThrow(
      'in project scope',
    );
    expect(await removeSkillCli(workdir, name, { env })).toEqual({ name, scope: 'user', path: userAgents });
    await expect(listDiscoveredSkillsCli(workdir, env)).resolves.toEqual([]);
  });

  it('installs a skill from a local git repository URL', async () => {
    const root = await makeTempDir('saturn-skill-git-');
    const repoWork = path.join(root, 'repo-work');
    const repoBare = path.join(root, 'repo.git');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    await mkdir(repoWork, { recursive: true });
    await mkdir(workdir, { recursive: true });

    await writeFile(
      path.join(repoWork, 'SKILL.md'),
      '---\nname: git-skill\ndescription: Installed from git repo\n---\n# Git Skill\n',
      'utf8',
    );
    await execFileAsync('git', ['init'], { cwd: repoWork });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoWork });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoWork });
    await execFileAsync('git', ['add', '.'], { cwd: repoWork });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoWork });
    await execFileAsync('git', ['clone', '--bare', repoWork, repoBare]);

    const added = await addSkillCli(workdir, pathToFileURL(repoBare).href, {
      scope: 'project',
      env: { ...process.env, SATURN_HOME: saturnHome },
    });
    expect(added.name).toBe('git-skill');
    expect(await readFile(path.join(added.path, 'SKILL.md'), 'utf8')).toContain('# Git Skill');
  });

  it('routes shipped top-level saturn skill list without --workspace', async () => {
    const root = await makeTempDir('saturn-skill-routed-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    await mkdir(path.join(workdir, '.saturn', 'skills', 'demo'), { recursive: true });
    await writeFile(
      path.join(workdir, '.saturn', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Routed skill test\n---\nBody\n',
      'utf8',
    );
    const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    const { stdout } = await execFileAsync(process.execPath, [entry, 'skill', 'list', '--json'], {
      cwd: workdir,
      env: { ...process.env, SATURN_HOME: saturnHome },
    });
    const parsed = JSON.parse(stdout) as { ok: boolean; skills: { name: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.skills.map((s) => s.name)).toContain('demo');
  });
});
