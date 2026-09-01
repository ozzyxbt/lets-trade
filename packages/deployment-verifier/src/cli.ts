#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { loadDeploymentVerifierConfig } from './config.js';
import { verifyDeployment } from './engine.js';
import { HttpFinalizedRpcClient } from './rpc.js';

const MAX_PROGRAM_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_IDL_BYTES = 2 * 1024 * 1024;

async function boundedFile(path: string, maximum: number, label: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readFile(path));
  if (bytes.length === 0 || bytes.length > maximum) {
    throw new Error(`${label} must contain 1..${maximum} bytes`);
  }
  return bytes;
}

export async function runDeploymentVerifierCli(
  environment: NodeJS.ProcessEnv,
  output: Pick<NodeJS.WriteStream, 'write'> = process.stdout,
  errorOutput: Pick<NodeJS.WriteStream, 'write'> = process.stderr,
): Promise<number> {
  try {
    const config = loadDeploymentVerifierConfig(environment);
    const artifactBytes =
      config.artifactPath === undefined
        ? undefined
        : await boundedFile(config.artifactPath, MAX_PROGRAM_ARTIFACT_BYTES, 'Program artifact');
    const idlBytes =
      config.idlPath === undefined
        ? undefined
        : await boundedFile(config.idlPath, MAX_IDL_BYTES, 'IDL artifact');
    let idl: unknown;
    if (idlBytes !== undefined) {
      idl = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(idlBytes)) as unknown;
    }
    const evidence = await verifyDeployment({
      rpc: new HttpFinalizedRpcClient(config.rpcUrl),
      expected: config.expected,
      ...(artifactBytes === undefined ? {} : { artifactBytes }),
      ...(idl === undefined ? {} : { idl }),
      ...(idlBytes === undefined ? {} : { idlBytes }),
    });
    const json = `${JSON.stringify(evidence, null, 2)}\n`;
    output.write(json);
    if (config.evidenceOutputPath !== undefined) {
      await writeFile(config.evidenceOutputPath, json, { encoding: 'utf8', flag: 'wx' });
    }
    return evidence.passed ? 0 : 1;
  } catch {
    errorOutput.write('Deployment verifier configuration or local artifact validation failed.\n');
    return 2;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectExecution) {
  process.exitCode = await runDeploymentVerifierCli(process.env);
}
