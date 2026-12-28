// What wmux asks a CLI before it launches a worker on it. The stand-ins answer
// at once and exit: one that went on as a worker would time the question out,
// and stay behind when the instance stops.

import { spawnSync } from 'node:child_process';

/** The exit code of a question the stand-in for `cli` answered, or null: it
 *  is a worker's launch. */
export function answerProbe(cli, args, env = process.env, run = spawnSync) {
  if (cli === 'claude') {
    // The worker fence tries a command in the real claude's sandbox. It brings
    // its own empty config folder, key and server on this computer: no
    // sign-in and no model is used. Anything else never reaches the real one.
    const selfTest = args.includes('wmux fence self-test') && env.ANTHROPIC_API_KEY === 'wmux-fence-self-test'
      && /^http:\/\/127\.0\.0\.1:\d+$/.test(env.ANTHROPIC_BASE_URL ?? '') && !!env.CLAUDE_CONFIG_DIR;
    if (args[0] === '--version' || selfTest) {
      if (!env.FACTORY_E2E_REAL_CLAUDE) return 1;
      return run(env.FACTORY_E2E_REAL_CLAUDE, args, { stdio: 'inherit' }).status ?? 1;
    }
    if (args[0] === 'auth') {
      process.stdout.write(`${JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })}\n`);
      return 0;
    }
  }
  if (cli === 'codex' && args[0] === 'login') return 0;
  return null;
}
