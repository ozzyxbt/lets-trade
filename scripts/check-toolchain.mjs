import { spawnSync } from 'node:child_process';

const probes = [
  ['Node.js', 'node', ['--version']],
  ['npm', 'npm', ['--version']],
  ['Corepack', 'corepack', ['--version']],
  ['pnpm', 'pnpm', ['--version']],
  ['Turborepo', 'turbo', ['--version']],
  ['Rust compiler', 'rustc', ['--version']],
  ['Cargo', 'cargo', ['--version']],
  ['rustup', 'rustup', ['--version']],
  ['Solana CLI', 'solana', ['--version']],
  ['Anchor CLI', 'anchor', ['--version']],
  ['Anchor Version Manager', 'avm', ['--version']],
  ['Docker client', 'docker', ['--version']],
  ['Docker Compose', 'docker', ['compose', 'version']],
];

let hasMissingRequiredTool = false;

for (const [label, command, args] of probes) {
  const result = spawnSync(command, args, { encoding: 'utf8', shell: false });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n')[0];
  const available = result.status === 0;

  if (!available && ['Rust compiler', 'Cargo', 'Solana CLI', 'Anchor CLI'].includes(label)) {
    hasMissingRequiredTool = true;
  }

  console.info(
    `${available ? 'ok' : 'missing'}\t${label}\t${output || result.error?.message || ''}`,
  );
}

if (hasMissingRequiredTool) {
  console.warn('Required Rust/Solana/Anchor tools are missing; program build gates cannot run.');
  process.exitCode = 1;
}
