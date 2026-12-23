#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const workflowArg = process.argv[2] || '.github/workflows/deploy-production.yml';
const workflowPath = path.resolve(process.cwd(), workflowArg);

function parseYamlFile(filePath) {
  const parsers = [
    {
      cmd: 'python3',
      args: [
        '-c',
        'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding="utf-8"))))',
        filePath
      ]
    },
    {
      cmd: 'ruby',
      args: [
        '-ryaml',
        '-rjson',
        '-e',
        'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))',
        filePath
      ]
    }
  ];

  const errors = [];
  for (const parser of parsers) {
    try {
      const out = execFileSync(parser.cmd, parser.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return JSON.parse(out);
    } catch (err) {
      errors.push(`${parser.cmd}: ${err.stderr?.toString().trim() || err.message}`);
    }
  }
  throw new Error(`Failed to parse YAML (${filePath}):\n${errors.join('\n')}`);
}

const raw = fs.readFileSync(workflowPath, 'utf8');
const errs = [];
const oks = [];

function check(cond, okMsg, failMsg) {
  if (cond) oks.push(okMsg);
  else errs.push(failMsg);
}

let doc;
try {
  doc = parseYamlFile(workflowPath);
  oks.push(`valid YAML (${path.relative(process.cwd(), workflowPath) || workflowPath})`);
} catch (err) {
  console.error('FAIL:', err.message);
  process.exit(1);
}

// Note: YAML 1.1 parsers (Ruby/PyYAML) parse unquoted `on:` key as boolean `true` -> JSON `"true"`.
const trigger = doc?.on ?? doc?.true;
const dryRunInput = trigger?.workflow_dispatch?.inputs?.dry_run;
check(
  Boolean(dryRunInput) &&
    dryRunInput.default === 'false' &&
    Array.isArray(dryRunInput.options) &&
    dryRunInput.options.includes('true') &&
    dryRunInput.options.includes('false'),
  'workflow_dispatch inputs.dry_run schema valid (default=false, options=[true,false])',
  'workflow_dispatch inputs.dry_run missing or misconfigured'
);

// Prevent accidental hardcoded private keys in workflow YAML
const keyHeaderRe = new RegExp('-----BEGIN [A-Z ]*' + 'PRIVATE KEY-----');
check(
  !keyHeaderRe.test(raw),
  'no hardcoded private key material in workflow YAML',
  'hardcoded private key header detected in workflow YAML'
);

const preflight = doc?.jobs?.preflight;
const deploy = doc?.jobs?.deploy;
check(Boolean(preflight && Array.isArray(preflight.steps)), 'preflight job defined', 'preflight job missing');
check(Boolean(deploy && Array.isArray(deploy.steps)), 'deploy job defined', 'deploy job missing');

const preflightSteps = Array.isArray(preflight?.steps) ? preflight.steps : [];
const deploySteps = Array.isArray(deploy?.steps) ? deploy.steps : [];

const sshStepIdx = preflightSteps.findIndex(
  (s) => s?.env?.ROCKCENT_PLATFORM_SSH_KEY === '${{ secrets.ROCKCENT_PLATFORM_SSH_KEY }}'
);
const installStepIdx = preflightSteps.findIndex(
  (s) => typeof s?.run === 'string' && /\bnpm\s+(install|ci)\b/.test(s.run)
);

check(
  sshStepIdx >= 0,
  'preflight references secrets.ROCKCENT_PLATFORM_SSH_KEY via env',
  'preflight missing secrets.ROCKCENT_PLATFORM_SSH_KEY env reference'
);
check(
  installStepIdx >= 0 && sshStepIdx >= 0 && sshStepIdx < installStepIdx,
  'private @rockcent/platform SSH auth runs before dependency install',
  'SSH auth step must appear before npm install/ci in preflight'
);

const sshRun = sshStepIdx >= 0 ? String(preflightSteps[sshStepIdx].run || '') : '';
const sshEnv = sshStepIdx >= 0 ? preflightSteps[sshStepIdx].env || {} : {};
check(
  sshEnv.DRY_RUN === '${{ inputs.dry_run }}',
  'SSH auth step receives DRY_RUN from inputs.dry_run for fail-closed reporting',
  'SSH auth step missing DRY_RUN: ${{ inputs.dry_run }} env binding'
);
check(
  /if\s+\[\s+-z\s+"\$\{ROCKCENT_PLATFORM_SSH_KEY:-\}"\s+\]/.test(sshRun) &&
    sshRun.includes('[fail-closed]') &&
    sshRun.includes('exit 1'),
  'missing ROCKCENT_PLATFORM_SSH_KEY fails closed with explicit error and exit 1',
  'SSH auth step must fail closed (exit 1 + [fail-closed]) when ROCKCENT_PLATFORM_SSH_KEY is empty'
);
check(
  sshRun.includes('BEGIN .*PRIVATE KEY') &&
    sshRun.includes('chmod 600 ~/.ssh/rockcent_platform') &&
    sshRun.includes('ssh-keyscan') &&
    sshRun.includes('IdentitiesOnly yes') &&
    sshRun.includes('StrictHostKeyChecking yes'),
  'SSH auth step validates private key, enforces 0600 permissions, known_hosts, and IdentitiesOnly',
  'SSH auth step missing key validation, chmod 600, known_hosts, IdentitiesOnly, or StrictHostKeyChecking yes'
);
check(
  sshRun.includes(
    'git config --global url."ssh://git@github.com/rockcent/rockcent-platform.git".insteadOf "https://github.com/rockcent/rockcent-platform.git"'
  ) &&
    sshRun.includes(
      'git config --global --add url."ssh://git@github.com/rockcent/rockcent-platform.git".insteadOf "git+https://github.com/rockcent/rockcent-platform.git"'
    ),
  'scoped git URL rewrite configured for rockcent/rockcent-platform HTTPS and git+HTTPS URLs',
  'missing scoped git config --global insteadOf rewrite for rockcent/rockcent-platform'
);

const installStep = installStepIdx >= 0 ? preflightSteps[installStepIdx] : null;
const installName = String(installStep?.name || '');
const installRun = String(installStep?.run || '');
check(
  !/optional fail must be WARN|@rockcent\/platform is optional/i.test(installName + '\n' + installRun) &&
    installRun.includes('node_modules/@rockcent/platform/package.json') &&
    installRun.includes('node_modules/@rockcent/platform/packages/web-client/dist/index.js') &&
    installRun.includes('exit 1'),
  'dependency install enforces @rockcent/platform package and dist presence (no optional fallback/skip)',
  'install step must verify @rockcent/platform package.json + web-client dist and forbid optional fallback'
);

const preflightNeeds = Array.isArray(deploy?.needs) ? deploy.needs : [deploy?.needs];
check(
  preflightNeeds.includes('preflight'),
  'deploy job depends on preflight (fail-closed gate)',
  'deploy job must declare needs: preflight'
);

const deployIf = String(deploy?.if || '');
check(
  deployIf.includes("github.ref == 'refs/heads/main'") &&
    deployIf.includes("github.event_name == 'workflow_dispatch'"),
  'deploy job restricted to main branch + manual workflow_dispatch',
  'deploy job if condition must require refs/heads/main and workflow_dispatch'
);

const syncStep = deploySteps.find(
  (s) =>
    s?.env?.SSH_KEY === '${{ secrets.ALIYUN_SSH_KEY }}' &&
    s?.env?.REMOTE_HOST === '${{ secrets.ALIYUN_HOST }}'
);
check(
  Boolean(syncStep),
  'deploy step references secrets.ALIYUN_SSH_KEY and secrets.ALIYUN_HOST',
  'deploy sync step missing ALIYUN_SSH_KEY or ALIYUN_HOST secret references'
);

const syncRun = String(syncStep?.run || '');
check(
  syncStep?.env?.DRY_RUN === '${{ inputs.dry_run }}' &&
    syncRun.includes('[fail-closed]') &&
    syncRun.includes('RSYNC_DRY_RUN=1 bash scripts/deploy-production.sh') &&
    syncRun.includes('bash scripts/deploy-production.sh'),
  'deploy sync step validates secrets fail-closed and branches cleanly on DRY_RUN=true',
  'deploy sync step missing fail-closed secret check or RSYNC_DRY_RUN=1 dry_run branch'
);

const smokeStep = deploySteps.find((s) => /public smoke/i.test(String(s?.name || '')));
check(
  Boolean(smokeStep) && String(smokeStep.if || '').trim() === "inputs.dry_run != 'true'",
  "Public smoke step guarded by inputs.dry_run != 'true' (skipped in dry_run)",
  "Public smoke step must use if: inputs.dry_run != 'true' (not step-scoped env.DRY_RUN)"
);

console.log('=== Deploy Workflow Check ===');
for (const o of oks) console.log('  OK   ' + o);
if (errs.length > 0) {
  for (const e of errs) console.error('  FAIL ' + e);
  process.exit(1);
}
console.log(`All ${oks.length} workflow checks PASSED.`);
