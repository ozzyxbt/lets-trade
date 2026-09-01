import { describe, expect, it } from 'vitest';

import { runDeploymentVerifierCli } from './cli.js';

describe('runDeploymentVerifierCli', () => {
  it('fails closed with generic diagnostics for invalid config', async () => {
    let stdout = '';
    let stderr = '';
    const code = await runDeploymentVerifierCli(
      { DESK_VERIFY_RPC_URL: 'https://secret.example/?key=never-print' },
      { write: (value) => ((stdout += String(value)), true) },
      { write: (value) => ((stderr += String(value)), true) },
    );
    expect(code).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toMatch(/configuration or local artifact validation failed/);
    expect(stderr).not.toContain('never-print');
  });
});
