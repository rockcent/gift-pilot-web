import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const WORKFLOW_PATH = path.join(ROOT, '.github/workflows/deploy-production.yml');
const CHECKER_PATH = path.join(ROOT, 'scripts/check-deploy-workflow.mjs');

function runChecker(targetPath) {
  return spawnSync(process.execPath, [CHECKER_PATH, targetPath], {
    cwd: ROOT,
    encoding: 'utf8'
  });
}

function parseWorkflowJson() {
  const attempts = [
    ['python3', ['-c', 'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding="utf-8"))))', WORKFLOW_PATH]],
    ['ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))', WORKFLOW_PATH]]
  ];
  for (const [cmd, args] of attempts) {
    try {
      const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return JSON.parse(out);
    } catch {
      // try next parser
    }
  }
  throw new Error('No YAML parser available (tried python3+PyYAML and ruby)');
}

function extractPrivateSshStepScript() {
  const doc = parseWorkflowJson();
  const step = doc.jobs.preflight.steps.find(
    (s) => s?.env?.ROCKCENT_PLATFORM_SSH_KEY === '${{ secrets.ROCKCENT_PLATFORM_SSH_KEY }}'
  );
  assert.ok(step && typeof step.run === 'string', 'private SSH auth step must exist');
  return step.run;
}

test('real deploy-production.yml passes static workflow check', () => {
  const res = runChecker(WORKFLOW_PATH);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /All \d+ workflow checks PASSED\./);
});

test('static workflow check rejects broken YAML, missing secrets, missing rewrite, and broken dry_run guards', () => {
  const original = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-check-neg-'));

  const mutations = [
    {
      name: 'invalid-yaml',
      mutate: () => 'name: broken\non: [\n'
    },
    {
      name: 'missing-platform-secret',
      mutate: (s) => s.replace('${{ secrets.ROCKCENT_PLATFORM_SSH_KEY }}', '')
    },
    {
      name: 'missing-insteadOf-rewrite',
      mutate: (s) =>
        s.replace(
          'git config --global url."ssh://git@github.com/rockcent/rockcent-platform.git".insteadOf "https://github.com/rockcent/rockcent-platform.git"',
          'echo "rewrite removed"'
        )
    },
    {
      name: 'regressed-public-smoke-dry-run-guard',
      mutate: (s) => s.replace("if: inputs.dry_run != 'true'", "if: env.DRY_RUN != 'true'")
    },
    {
      name: 'removed-rsync-dry-run',
      mutate: (s) => s.replace('RSYNC_DRY_RUN=1 bash scripts/deploy-production.sh', 'echo skipped')
    },
    {
      name: 'reintroduced-optional-fallback',
      mutate: (s) =>
        s.replace(
          'Install deps (strict, private @rockcent/platform required)',
          'Install deps (@rockcent/platform is optional)'
        )
    }
  ];

  try {
    for (const m of mutations) {
      const f = path.join(tmpDir, `${m.name}.yml`);
      fs.writeFileSync(f, m.mutate(original), 'utf8');
      const res = runChecker(f);
      assert.notEqual(res.status, 0, `mutation "${m.name}" should fail static check`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('private SSH auth step fails closed during dry_run=true when secret is missing or malformed', () => {
  const script = extractPrivateSshStepScript();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-ssh-failclosed-'));

  try {
    const missingRes = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        ROCKCENT_PLATFORM_SSH_KEY: '',
        DRY_RUN: 'true'
      }
    });
    assert.notEqual(missingRes.status, 0);
    assert.match(missingRes.stdout + missingRes.stderr, /\[fail-closed\].*ROCKCENT_PLATFORM_SSH_KEY.*dry_run=true/);
    assert.equal(fs.existsSync(path.join(fakeHome, '.ssh/rockcent_platform')), false);

    const malformedRes = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        ROCKCENT_PLATFORM_SSH_KEY: 'not-a-valid-key',
        DRY_RUN: 'true'
      }
    });
    assert.notEqual(malformedRes.status, 0);
    assert.match(malformedRes.stdout + malformedRes.stderr, /\[fail-closed\].*dry_run=true/);
    assert.equal(fs.existsSync(path.join(fakeHome, '.ssh/rockcent_platform')), false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('private SSH auth step configures 0600 key, SSH config, and scoped git insteadOf rewrites in isolated HOME', () => {
  const script = extractPrivateSshStepScript();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-ssh-ok-'));
  const fakeBin = path.join(fakeHome, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });

  // Stub ssh-keyscan to avoid network dependency in unit test
  const keyscanStub = path.join(fakeBin, 'ssh-keyscan');
  fs.writeFileSync(
    keyscanStub,
    '#!/usr/bin/env bash\necho "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"\n',
    { mode: 0o755 }
  );

  // Build a synthetic non-secret PEM-shaped fixture dynamically
  const syntheticFixture = [
    '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----',
    'SYNTHETIC-TEST-FIXTURE-NOT-A-REAL-KEY',
    '-----END ' + 'OPENSSH PRIVATE KEY-----'
  ].join('\n');

  try {
    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        PATH: `${fakeBin}:${process.env.PATH || ''}`,
        ROCKCENT_PLATFORM_SSH_KEY: syntheticFixture,
        DRY_RUN: 'true'
      }
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const keyFile = path.join(fakeHome, '.ssh/rockcent_platform');
    const mode = fs.statSync(keyFile).mode & 0o777;
    assert.equal(mode, 0o600);

    const sshConfig = fs.readFileSync(path.join(fakeHome, '.ssh/config'), 'utf8');
    assert.match(sshConfig, /Host github\.com/);
    assert.match(sshConfig, /IdentityFile ~\/\.ssh\/rockcent_platform/);
    assert.match(sshConfig, /IdentitiesOnly yes/);
    assert.match(sshConfig, /StrictHostKeyChecking yes/);

    const rewrites = execFileSync(
      'git',
      ['config', '--global', '--get-all', 'url.ssh://git@github.com/rockcent/rockcent-platform.git.insteadOf'],
      { encoding: 'utf8', env: { ...process.env, HOME: fakeHome } }
    )
      .trim()
      .split('\n');

    assert.deepEqual(rewrites, [
      'https://github.com/rockcent/rockcent-platform.git',
      'git+https://github.com/rockcent/rockcent-platform.git'
    ]);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
