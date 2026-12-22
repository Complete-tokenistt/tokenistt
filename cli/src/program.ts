import { Command, CommanderError } from 'commander';
import { createRequire } from 'node:module';
import { CliError, ExitCode } from './core/errors.js';
import { Output, shouldUseColor } from './core/output.js';
import { createContext, type Context, type GlobalOptions } from './context.js';
import { registerAgents } from './commands/agents.js';
import { registerAuth } from './commands/auth.js';
import { registerBreaker } from './commands/breaker.js';
import { registerConnect } from './commands/connect.js';
import { registerGraph } from './commands/graph.js';
import { registerImpact } from './commands/impact.js';
import { registerInit } from './commands/init.js';
import { registerMap } from './commands/map.js';
import { registerContext } from './commands/context.js';
import { registerMcp } from './commands/mcp.js';
import { registerMemory } from './commands/memory.js';
import { registerNano } from './commands/nano.js';
import { registerReports } from './commands/reports.js';
import { registerSearch } from './commands/search.js';
import { registerRun } from './commands/run.js';
import { registerSessions } from './commands/sessions.js';
import { registerSetup } from './commands/setup.js';
import { registerSync } from './commands/sync.js';
import { registerTestRequest } from './commands/test-request.js';
import { registerWatch } from './commands/watch.js';

const require = createRequire(import.meta.url);
export const VERSION: string = (require('../package.json') as { version: string }).version;

export interface ProgramDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

export function buildProgram(deps: ProgramDeps = {}): Command {
  const env = deps.env ?? process.env;
  const program = new Command('tokenistt')
    .description('Open-source AI cost visibility and governance, with developer intelligence for your repositories')
    .version(VERSION, '-V, --version')
    .option('--json', 'machine-readable output on stdout')
    .option('--quiet', 'suppress informational output')
    .option('--verbose', 'debug output on stderr (secrets redacted)')
    .option('--no-color', 'disable coloured output')
    .option('--api-url <url>', 'gateway URL (overrides TOKENISTT_API_URL and the saved config)')
    .showHelpAfterError('(add --help for usage)')
    .addHelpText(
      'after',
      [
        '',
        'Run `tokenistt nano install` to download Nano V1, then `tokenistt nano sync` inside a repository.',
        'New here? Run `tokenistt setup` for a guided walk-through, or by hand, in a Git repository:',
        '  tokenistt setup --agent-prompt        print a setup prompt to give your AI coding agent',
        '  tokenistt init                       set up this repo (no network needed)',
        '  tokenistt agents connect claude-code track your coding agent (codex, antigravity too)',
        '  tokenistt run claude                 start your agent here, tracked, with a live status line',
        '  tokenistt watch                      follow agent sessions live (needs its own pane)',
        '  tokenistt doctor                     check that everything is wired up',
        '',
        'Groups:',
        '  Understand code   map, graph, search, analyze, impact, changes, context, memory',
        '  Watch agents      run, agents, sessions, watch, mcp',
        '  Gateway and cost  login, logout, auth, connect, test-request, usage, cost, models, providers, policy, optimize, sync, breaker',
        '',
        'Everything except the gateway group works offline.',
      ].join('\n'),
    )
    .exitOverride();

  const getCtx = (cmd: Command): Context => createContext(cmd.optsWithGlobals() as GlobalOptions, VERSION, env, deps.fetch);

  program.action(async (_o: unknown, cmd: Command) => {
    const { runDashboard } = await import('./commands/dashboard.js');
    await runDashboard(getCtx(cmd), () => program.outputHelp());
  });

  registerSetup(program, getCtx);
  registerAuth(program, getCtx);
  registerConnect(program, getCtx);
  registerTestRequest(program, getCtx);
  registerInit(program, getCtx);
  registerMap(program, getCtx);
  registerGraph(program, getCtx);
  registerAgents(program, getCtx);
  registerSessions(program, getCtx);
  registerWatch(program, getCtx);
  registerRun(program, getCtx);
  registerMemory(program, getCtx);
  registerNano(program, getCtx);
  registerContext(program, getCtx);
  registerMcp(program, getCtx);
  registerImpact(program, getCtx);
  registerSearch(program, getCtx);
  registerSync(program, getCtx);
  registerReports(program, getCtx);
  registerBreaker(program, getCtx);
  return program;
}

/** Parse and run; returns the process exit code instead of exiting so it can be tested. */
export async function execute(argv: string[], deps: ProgramDeps = {}): Promise<number> {
  const program = buildProgram(deps);
  const wantsJson = argv.includes('--json');
  const out = new Output({ json: wantsJson, color: shouldUseColor(deps.env ?? process.env, process.stderr.isTTY, argv.includes('--no-color')), verbose: argv.includes('--verbose') });
  // Commands report non-fatal outcomes (offline, unauthorized) via process.exitCode; collect and restore it
  // so callers (and tests) decide what the real process exit code is.
  const previous = process.exitCode;
  process.exitCode = 0;
  try {
    await program.parseAsync(argv);
    return Number(process.exitCode ?? 0);
  } catch (err) {
    if (err instanceof CommanderError) {
      // --help / --version exit 0; real usage mistakes are already printed by commander
      return err.exitCode === 0 ? 0 : ExitCode.Usage;
    }
    if (err instanceof CliError) {
      out.error(err.message, err.hint, err.exitCode);
      return err.exitCode;
    }
    out.error(`Unexpected error: ${err instanceof Error ? err.message : String(err)}`, 'Re-run with --verbose; if it persists, please open an issue.', ExitCode.Error);
    if (out.verbose && err instanceof Error && err.stack) process.stderr.write(`${err.stack}\n`);
    return ExitCode.Error;
  } finally {
    process.exitCode = previous;
  }
}
