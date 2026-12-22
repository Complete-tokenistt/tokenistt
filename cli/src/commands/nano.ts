import type { Command } from 'commander';
import type { Context } from '../context.js';
import { CliError } from '../core/errors.js';
import { nanoContext, nanoProfile, probeNano } from '../memory/nano.js';
import { installNano, startNano } from '../memory/nano-startup.js';
import { initProject, requireProject, requireRepo } from '../store/project.js';
import { openDatabase } from '../store/db.js';
import { extractMemories } from '../memory/extract.js';
import { buildContext } from '../context/engine.js';

export function registerNano(program: Command, getCtx: (cmd: Command) => Context): void {
  const nano = program.command('nano')
    .description('Manage the local Nano model or retrieve repository context')
    .argument('[task]', 'coding task to retrieve context for')
    .action(async (task: string | undefined, _opts: unknown, cmd: Command) => {
      const ctx = getCtx(cmd);
      const project = requireProject(process.cwd());
      const db = openDatabase(project.repo.root);
      try {
        extractMemories(project, db);
        const context = await nanoContext(project.repo.root, db, buildContext(project, db, { task: task ?? 'Repository orientation' }));
        ctx.out.result({ context }, () => ctx.out.line(context));
      } finally {
        db.close();
      }
    });

  nano.command('install')
    .description('Download and load the Nano model with Ollama (v1 is 366 MB)')
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = getCtx(cmd);
      const model = nanoProfile(ctx.env).name;
      ctx.out.info(`Installing ${model} in local Ollama. The first download may take a few minutes.`);
      try {
        await installNano(ctx.env);
      } catch (error) {
        const detail = error instanceof Error && 'code' in error && error.code === 'ENOENT'
          ? 'Ollama is missing from PATH.' : error instanceof Error ? error.message : String(error);
        throw new CliError(`Nano installation failed: ${detail}`, 1, 'Install or start Ollama from https://ollama.com/download, then retry.');
      }
      const runtime = await probeNano(ctx.env);
      if (runtime.state !== 'loaded') throw new CliError('Nano installed but did not remain loaded. Run `tokenistt nano status` to inspect it.');
      ctx.out.result({ model, ...runtime }, () => ctx.out.line(`${model} is loaded. Run tokenistt nano sync in your repository.`));
    });

  nano.command('status')
    .description('Check the local model without starting Ollama or downloading weights')
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = getCtx(cmd);
      const model = nanoProfile(ctx.env).name;
      const runtime = await probeNano(ctx.env);
      ctx.out.result({ model, ...runtime }, () => ctx.out.line(`${model}: ${runtime.state}`));
    });

  nano.command('sync')
    .description('Refresh local project context and connect installed coding agents to Nano')
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = getCtx(cmd);
      const model = nanoProfile(ctx.env).name;
      const project = initProject(requireRepo(process.cwd())).project;
      const result = await startNano(project, ctx);
      ctx.out.result({ model, ...result }, () => {
        ctx.out.line(`${model}: ${result.loaded ? 'loaded' : 'unavailable'}`);
        ctx.out.line(`Project integrations: ${result.configured.join(', ') || 'none detected'}`);
        for (const issue of result.issues) ctx.out.warn(issue);
      });
      if (!result.loaded || result.issues.length) process.exitCode = 1;
    });
}
