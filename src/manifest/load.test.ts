import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadManifest, loadManifestWithDiagnostics } from './load.js';
import { ManifestError } from './error.js';
import { PRESET_CAPABILITIES, type Manifest } from './types.js';

/**
 * Write YAML to a temp file, return its path; caller cleans the root.
 * The manifest sits one level below the mkdtemp root, so a `../<repo>` path
 * resolves inside the root and never reads a dir in the host temp dir.
 */
function fixture(yaml: string): { path: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'karst-manifest-'));
  const dir = join(root, 'proj');
  mkdirSync(dir);
  const path = join(dir, 'karst.yml');
  writeFileSync(path, yaml);
  return { path, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const VALID = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  backend:
    repoPath: ../backend
    service:
      start: npm run dev
      health: "http://{host}:{port}/health"
      ports:
        - { name: http, env: PORT, default: 3000 }
        - { name: debug, env: DEBUG_PORT, default: 9229 }
      dependsOn: []
  frontend:
    repoPath: ../frontend
    service:
      start: npm run dev
      ports:
        - { name: http, env: PORT, default: 5173 }
      dependsOn:
        - target: backend
          port: http
          bind:
            - { env: VITE_API_URL, template: "http://{host}:{port}" }
`;

describe('loadManifest', () => {
  it('parses a valid manifest into the typed model', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      const m = loadManifest(path);
      expect(m.host).toBe('localhost');
      expect(m.portRange).toEqual([4000, 4999]);
      expect(m.baselineBranch).toBe('develop');
      expect(Object.keys(m.repositories)).toEqual(['backend', 'frontend']);

      const be = m.repositories.backend!;
      expect(be.repoPath).toBe('../backend');
      expect(be.service!.start).toBe('npm run dev');
      expect(be.service!.health).toBe('http://{host}:{port}/health');
      expect(be.service!.ports).toHaveLength(2);
      expect(be.service!.ports[0]).toEqual({ name: 'http', env: 'PORT', default: 3000 });
      expect(be.service!.dependsOn).toEqual([]);

      const fe = m.repositories.frontend!;
      expect(fe.service!.dependsOn[0]).toEqual({
        target: 'backend',
        port: 'http',
        bind: [{ env: 'VITE_API_URL', template: 'http://{host}:{port}' }],
      });
    } finally {
      cleanup();
    }
  });

  it('defaults hasMigrations to false when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      const m = loadManifest(path);
      expect(m.repositories.backend!.hasMigrations).toBe(false);
      expect(m.repositories.frontend!.hasMigrations).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('reads hasMigrations when declared', () => {
    const yaml = VALID.replace(
      '      dependsOn: []\n  frontend:',
      '      dependsOn: []\n    hasMigrations: true\n  frontend:',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).repositories.backend!.hasMigrations).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('reads sandbox.setupHosts and refuses an empty list or a bad host', () => {
    const withHosts = (v: string) => VALID.replace('    repoPath: ../backend', `    repoPath: ../backend\n    sandbox:\n      setup: npm ci\n      setupHosts: ${v}`);
    const ok = fixture(withHosts('[registry.npmjs.org, "*.githubusercontent.com"]'));
    try {
      expect(loadManifest(ok.path).repositories.backend!.sandbox).toEqual({ setup: 'npm ci', setupHosts: ['registry.npmjs.org', '*.githubusercontent.com'] });
    } finally {
      ok.cleanup();
    }
    for (const bad of ['[]', 'x.io', '["a b"]', '["host.docker.internal"]', '[""]', '["https://x.io"]']) {
      const f = fixture(withHosts(bad));
      try {
        expect(() => loadManifest(f.path)).toThrow(/sandbox\.setupHosts/);
      } finally {
        f.cleanup();
      }
    }
  });

  it('reads repository sandbox.setup and refuses a blank or non-string one', () => {
    const withSetup = (v: string) => VALID.replace('    repoPath: ../backend', `    repoPath: ../backend\n    sandbox:\n      setup: ${v}`);
    const ok = fixture(withSetup('npm ci'));
    try {
      const m = loadManifest(ok.path);
      expect(m.repositories.backend!.sandbox).toEqual({ setup: 'npm ci' });
      expect(m.repositories.frontend!.sandbox).toBeUndefined();
    } finally {
      ok.cleanup();
    }
    for (const bad of ['""', '42']) {
      const f = fixture(withSetup(bad));
      try {
        expect(() => loadManifest(f.path)).toThrow(/sandbox\.setup/);
      } finally {
        f.cleanup();
      }
    }
  });

  it('reads repository graphWorkspace and refuses a bad path, key or type', () => {
    const withBlock = (block: string) =>
      VALID.replace('    repoPath: ../backend', `    repoPath: ../backend\n    graphWorkspace:\n${block}`);
    const ok = fixture(withBlock('      link: [.venv, vendor/bundle]\n      setup: uv sync --frozen\n      setupWhen: [uv.lock]'));
    try {
      const m = loadManifest(ok.path);
      expect(m.repositories.backend!.graphWorkspace).toEqual({
        link: ['.venv', 'vendor/bundle'],
        setup: 'uv sync --frozen',
        setupWhen: ['uv.lock'],
      });
      expect(m.repositories.frontend!.graphWorkspace).toBeUndefined();
    } finally {
      ok.cleanup();
    }
    const empty = fixture(withBlock('      link: []'));
    try {
      expect(loadManifest(empty.path).repositories.backend!.graphWorkspace).toEqual({ link: [] });
    } finally {
      empty.cleanup();
    }
    for (const bad of [
      '      link: [/abs]',
      '      link: [../up]',
      '      link: [.git]',
      '      setup: ""',
      '      setupWhen: [42]',
      '      other: 1',
    ]) {
      const f = fixture(withBlock(bad));
      try {
        expect(() => loadManifest(f.path), bad).toThrow(/graphWorkspace/);
      } finally {
        f.cleanup();
      }
    }
  });

  it('reads a repository baselineBranch override while leaving others inherited', () => {
    const yaml = VALID.replace(
      '    repoPath: ../backend',
      '    repoPath: ../backend\n    baselineBranch: release',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.repositories.backend!.baselineBranch).toBe('release');
      expect(m.repositories.frontend!.baselineBranch).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('rejects conflicting baseline branches for entries sharing one repoPath', () => {
    const yaml = VALID
      .replace(
        '    repoPath: ../backend',
        '    repoPath: ../shared\n    baselineBranch: release',
      )
      .replace('    repoPath: ../frontend', '    repoPath: ../shared');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(
        /repositories "backend" and "frontend".*repoPath.*different baseline branches/,
      );
    } finally {
      cleanup();
    }
  });

  it('accepts repository names that differ in case', () => {
    const yaml = VALID.replace('  backend:', '  BE:').replace('target: backend', 'target: BE');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(Object.keys(loadManifest(path).repositories)).toEqual(['BE', 'frontend']);
    } finally {
      cleanup();
    }
  });

  it('rejects two repository names that differ only by case', () => {
    const yaml = VALID.replace('  frontend:', '  BACKEND:');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(
        /repositories "backend" and "BACKEND" differ only by case/,
      );
    } finally {
      cleanup();
    }
  });

  it('throws a clear error on an unknown dependsOn.target', () => {
    const yaml = VALID.replace('target: backend', 'target: nonexistent');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/nonexistent/);
    } finally {
      cleanup();
    }
  });

  it('throws when a port slot is missing its env field', () => {
    const yaml = VALID.replace('{ name: http, env: PORT, default: 3000 }', '{ name: http, default: 3000 }');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/env/i);
    } finally {
      cleanup();
    }
  });

  it('throws when a dependsOn.port names a slot the target does not have', () => {
    const yaml = VALID.replace('port: http', 'port: ws');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/ws/);
    } finally {
      cleanup();
    }
  });

  it('throws on malformed YAML', () => {
    const { path, cleanup } = fixture('host: [unclosed');
    try {
      expect(() => loadManifest(path)).toThrow();
    } finally {
      cleanup();
    }
  });

  it('throws when repositories is empty or missing', () => {
    const { path, cleanup } = fixture('host: localhost\nportRange: [4000,4999]\nbaselineBranch: develop\n');
    try {
      expect(() => loadManifest(path)).toThrow(/repositories/i);
    } finally {
      cleanup();
    }
  });

  it('throws when portRange is not a [min,max] number pair', () => {
    const yaml = VALID.replace('portRange: [4000, 4999]', 'portRange: 4000');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/portRange/);
    } finally {
      cleanup();
    }
  });

  it('throws when portRange min exceeds max', () => {
    const yaml = VALID.replace('portRange: [4000, 4999]', 'portRange: [4999, 4000]');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/exceeds max/);
    } finally {
      cleanup();
    }
  });

  describe('per-service portRange', () => {
    it('reads an optional per-service portRange from the manifest', () => {
      const yaml = VALID.replace(
        '      dependsOn: []\n',
        '      portRange: [5000, 5100]\n      dependsOn: []\n',
      );
      const { path, cleanup } = fixture(yaml);
      try {
        expect(loadManifest(path).repositories.backend!.service!.portRange).toEqual([5000, 5100]);
      } finally {
        cleanup();
      }
    });

    it('defaults service.portRange to undefined when absent', () => {
      const { path, cleanup } = fixture(VALID);
      try {
        expect(loadManifest(path).repositories.backend!.service!.portRange).toBeUndefined();
      } finally {
        cleanup();
      }
    });

    it('throws when service.portRange is not a [min, max] number pair', () => {
      const yaml = VALID.replace(
        '      dependsOn: []\n',
        '      portRange: 5000\n      dependsOn: []\n',
      );
      const { path, cleanup } = fixture(yaml);
      try {
        expect(() => loadManifest(path)).toThrow(/service\.portRange must be a \[min, max\] number pair/);
      } finally {
        cleanup();
      }
    });

    it('throws when service.portRange min exceeds max', () => {
      const yaml = VALID.replace(
        '      dependsOn: []\n',
        '      portRange: [5100, 5000]\n      dependsOn: []\n',
      );
      const { path, cleanup } = fixture(yaml);
      try {
        expect(() => loadManifest(path)).toThrow(/exceeds max/);
      } finally {
        cleanup();
      }
    });

    it('throws when a service.portRange endpoint is not a valid port', () => {
      const yaml = VALID.replace(
        '      dependsOn: []\n',
        '      portRange: [0, 5000]\n      dependsOn: []\n',
      );
      const { path, cleanup } = fixture(yaml);
      try {
        expect(() => loadManifest(path)).toThrow(/1 and 65535/);
      } finally {
        cleanup();
      }
    });

    it('accepts an incomplete portRange on a disabled draft repository', () => {
      const yaml = VALID
        .replace(
          '    repoPath: ../backend\n    service:',
          '    repoPath: ../backend\n    enabled: false\n    service:',
        )
        .replace(
          '    repoPath: ../frontend\n    service:',
          '    repoPath: ../frontend\n    enabled: false\n    service:',
        )
        .replace(
          '      dependsOn: []\n',
          '      portRange: [0, 0]\n      dependsOn: []\n',
        );
      const { path, cleanup } = fixture(yaml);
      try {
        expect(loadManifest(path).repositories.backend!.service!.portRange).toEqual([0, 0]);
      } finally {
        cleanup();
      }
    });

    it('rejects a portRange at repository level as a stray runtime field', () => {
      const yaml = VALID.replace(
        '    repoPath: ../backend\n    service:',
        '    repoPath: ../backend\n    portRange: [5000, 5100]\n    service:',
      );
      const { path, cleanup } = fixture(yaml);
      try {
        expect(() => loadManifest(path)).toThrow(/at repository level/);
        expect(() => loadManifest(path)).toThrow(/move it under/);
      } finally {
        cleanup();
      }
    });
  });

  it('throws when top level is not a mapping', () => {
    const { path, cleanup } = fixture('- just\n- a\n- list\n');
    try {
      expect(() => loadManifest(path)).toThrow(/top level/);
    } finally {
      cleanup();
    }
  });

  it('throws when a dependsOn edge has an empty bind', () => {
    const yaml = VALID.replace(
      'bind:\n            - { env: VITE_API_URL, template: "http://{host}:{port}" }',
      'bind: []',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/bind/);
    } finally {
      cleanup();
    }
  });

  it('throws when a repository is missing repoPath', () => {
    const yaml = VALID.replace('    repoPath: ../backend\n', '');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/repoPath/);
    } finally {
      cleanup();
    }
  });

  it('throws when a DECLARED service has no ports', () => {
    const yaml = VALID.replace(
      '      ports:\n        - { name: http, env: PORT, default: 5173 }\n',
      '      ports: []\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/ports/);
    } finally {
      cleanup();
    }
  });

  it('throws ManifestError when the file does not exist', () => {
    expect(() => loadManifest('/no/such/karst.yml')).toThrow(/cannot read/);
  });

  // Every validation message must say WHICH karst.yml is wrong: a user may have
  // one per project plus the example, and a bare "portRange must be ..." is not
  // actionable against a set of files.
  it('names the offending file in the error message', () => {
    const { path, cleanup } = fixture(VALID.replace('portRange: [4000, 4999]', 'portRange: 4000'));
    try {
      expect(() => loadManifest(path)).toThrow(path);
    } finally {
      cleanup();
    }
  });

  // Task 8: `uat.testerVerifier` is a host-authored GateDef (never AI output)
  // and must survive load with its shape intact.
  it('loads an optional uat.testerVerifier gate', () => {
    const yaml = `${VALID}
uat:
  testerVerifier:
    name: verify-uat
    kind: command
    command: ./scripts/verify-uat.sh
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).uat?.testerVerifier).toEqual({
        name: 'verify-uat',
        kind: 'command',
        command: './scripts/verify-uat.sh',
      });
    } finally {
      cleanup();
    }
  });

  it('parses a gate\'s sandbox field and rejects an unknown value', () => {
    const gate = (v: string) => `${VALID}
uat:
  gates:
    - name: visual
      kind: command
      command: docker
      sandbox: ${v}
`;
    const good = fixture(gate('host'));
    try {
      expect(loadManifest(good.path).uat?.gates?.[0]?.sandbox).toBe('host');
    } finally {
      good.cleanup();
    }
    const bad = fixture(gate('nowhere'));
    try {
      expect(() => loadManifest(bad.path)).toThrow(/sandbox must be one of: host, inside/);
    } finally {
      bad.cleanup();
    }
  });

  it('leaves uat.testerVerifier absent for a manifest without a uat block', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).uat).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  // Task 3.1: uat.testerObservations.blockingSeverity — the ONE manifest knob
  // that lets a project opt a Tester observation's severity into blocking
  // UAT's verdict. Defaults to 'none' so every existing manifest, and every
  // manifest that omits the block entirely, behaves byte-identically.
  it('reads uat.testerObservations.blockingSeverity', () => {
    const yaml = `${VALID}
uat:
  maxFixAttempts: 2
  testerObservations:
    blockingSeverity: high
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).uat?.testerObservations?.blockingSeverity).toBe('high');
    } finally {
      cleanup();
    }
  });

  describe('uat.testerObservations.onSkip (T861)', () => {
    const read = (onSkip: string | null) => {
      const yaml = `${VALID}
uat:
  maxFixAttempts: 2
  testerObservations:
    blockingSeverity: none
${onSkip === null ? '' : `    onSkip: ${onSkip}\n`}`;
      const { path, cleanup } = fixture(yaml);
      try {
        return loadManifest(path).uat?.testerObservations;
      } finally {
        cleanup();
      }
    };

    it.each(['pass', 'reask', 'reask-then-park'])('accepts %s', (value) => {
      expect(read(value)?.onSkip).toBe(value);
    });

    it('leaves onSkip absent (= pass) when omitted', () => {
      expect(read(null)).toEqual({ blockingSeverity: 'none' });
    });

    it('rejects any other value with the documented text', () => {
      expect(() => read('park')).toThrow('uat.testerObservations.onSkip must be one of: pass, reask, reask-then-park');
    });
  });

  describe('uat.testerObservations.requireEvidence', () => {
    const read = (block: string | null) => {
      const yaml = `${VALID}
uat:
  maxFixAttempts: 2
  testerObservations:
    blockingSeverity: none
${block === null ? '' : block}`;
      const { path, cleanup } = fixture(yaml);
      try {
        return loadManifest(path).uat?.testerObservations;
      } finally {
        cleanup();
      }
    };
    const ok = `    requireEvidence:
      file: '.karst/uat-scratch/out/**/summary.json'
      whenChanged: ['src/ui/**', 'src/extension.ts']
`;

    it('reads a valid rule', () => {
      expect(read(ok)?.requireEvidence).toEqual({
        file: '.karst/uat-scratch/out/**/summary.json',
        whenChanged: ['src/ui/**', 'src/extension.ts'],
      });
    });
    it('keeps onSkip beside it', () => {
      expect(read(`    onSkip: reask\n${ok}`)).toMatchObject({ onSkip: 'reask', requireEvidence: { file: expect.any(String) } });
    });
    it('is absent when omitted', () => {
      expect(read(null)?.requireEvidence).toBeUndefined();
    });
    it.each([
      ['a non-mapping', '    requireEvidence: yes\n', 'requireEvidence must be a mapping'],
      ['a missing file', "    requireEvidence:\n      whenChanged: ['a/**']\n", 'requireEvidence.file must be a non-empty string'],
      ['an absolute file', "    requireEvidence:\n      file: /x/summary.json\n      whenChanged: ['a/**']\n", 'requireEvidence.file must be a repo-relative glob'],
      ['an empty whenChanged', "    requireEvidence:\n      file: a.json\n      whenChanged: []\n", 'requireEvidence.whenChanged must be a non-empty list'],
      ['a parent segment', "    requireEvidence:\n      file: a.json\n      whenChanged: ['../x']\n", 'whenChanged[0] must be a repo-relative glob'],
    ])('rejects %s', (_n, block, message) => {
      expect(() => read(block)).toThrow(message);
    });
  });

  describe('uat.harnesses', () => {
    const read = (block: string) => {
      const { path, cleanup } = fixture(`${VALID}
uat:
  maxFixAttempts: 2
${block}`);
      try {
        return loadManifest(path).uat?.harnesses;
      } finally {
        cleanup();
      }
    };
    const entry = (extra = '', over: Record<string, string> = {}) => {
      const f = { name: 'sbx', evidence: "'.karst/uat-scratch/out/sbx/**/summary.json'", ...over };
      return `  harnesses:
    - name: ${f.name}
      whenChanged: ['src/sbx/**']
      start: ./start.sh
      stop: ./stop.sh
      evidence: ${f.evidence}
${extra}`;
    };

    it('reads a valid harness', () => {
      expect(read(entry('      startTimeoutSeconds: 30\n      description: a real sandbox\n'))).toEqual([
        {
          name: 'sbx',
          whenChanged: ['src/sbx/**'],
          start: './start.sh',
          stop: './stop.sh',
          evidence: '.karst/uat-scratch/out/sbx/**/summary.json',
          startTimeoutSeconds: 30,
          description: 'a real sandbox',
        },
      ]);
    });
    it('is absent when omitted or empty', () => {
      expect(read('  harnesses: []\n')).toBeUndefined();
      expect(read('  testDir: x\n')).toBeUndefined();
    });
    it.each([
      ['a non-list', '  harnesses: yes\n', 'uat.harnesses must be a list'],
      ['a bad name', entry('', { name: '../x' }), 'harnesses[0].name must match'],
      ['evidence outside the harness folder', entry('', { evidence: "'.karst/uat-scratch/out/other/**'" }), 'evidence must start with ".karst/uat-scratch/out/sbx/"'],
      ['a bad timeout', entry('      startTimeoutSeconds: 0\n'), 'startTimeoutSeconds must be a whole number >= 1'],
      ['a missing start', entry().replace('      start: ./start.sh\n', ''), 'harnesses[0].start must be a non-empty string'],
      ['a duplicate name', entry() + entry().replace('  harnesses:\n', ''), 'used twice'],
    ])('rejects %s', (_n, block, message) => {
      expect(() => read(block)).toThrow(message);
    });
  });

  it('defaults uat.testerObservations.blockingSeverity to none', () => {
    const yaml = `${VALID}
uat:
  maxFixAttempts: 2
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).uat?.testerObservations?.blockingSeverity ?? 'none').toBe('none');
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown uat.testerObservations.blockingSeverity', () => {
    const yaml = `${VALID}
uat:
  maxFixAttempts: 2
  testerObservations:
    blockingSeverity: URGENT
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/blockingSeverity/);
    } finally {
      cleanup();
    }
  });

  // T663: uat.tester.tokenBudget — the per-target fresh-token budget. Absent →
  // the Tester's own default, so a manifest that omits the block is unchanged.
  it('reads uat.tester.tokenBudget', () => {
    const yaml = `${VALID}
uat:
  maxFixAttempts: 2
  tester:
    tokenBudget: 250000
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).uat?.tester?.tokenBudget).toBe(250_000);
    } finally {
      cleanup();
    }
  });

  it('leaves uat.tester absent when the manifest omits the block', () => {
    const yaml = `${VALID}
uat:
  maxFixAttempts: 2
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).uat?.tester).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('rejects a non-positive uat.tester.tokenBudget', () => {
    const yaml = `${VALID}
uat:
  maxFixAttempts: 2
  tester:
    tokenBudget: 0
`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/uat\.tester\.tokenBudget/);
    } finally {
      cleanup();
    }
  });
});

describe('repositories without a service', () => {
  const DOCS = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  docs:
    repoPath: ../docs
    signals: [readme, guide]
`;

  // The motivating case: karst's own extension repo is edited, never run. Before
  // this, registering it required inventing a fake start command and a fake port.
  it('accepts a repository that declares no service', () => {
    const { path, cleanup } = fixture(DOCS);
    try {
      const docs = loadManifest(path).repositories.docs!;
      expect(docs.repoPath).toBe('../docs');
      expect(docs.service).toBeUndefined();
      expect(docs.signals).toEqual(['readme', 'guide']);
    } finally {
      cleanup();
    }
  });

  it('accepts a manifest whose repositories are ALL non-runnable', () => {
    const { path, cleanup } = fixture(DOCS);
    try {
      expect(Object.keys(loadManifest(path).repositories)).toEqual(['docs']);
    } finally {
      cleanup();
    }
  });

  // A half-migrated file leaves runtime fields at repository level, where they
  // are inert — accepting them would silently turn a runnable repo into a
  // non-runnable one and nothing would ever start.
  it.each(['start: npm run dev', 'ports: []', 'dependsOn: []', 'health: "http://x"', 'portRange: [5000, 5100]'])(
    'rejects the stray repository-level runtime field %s',
    (field) => {
      const { path, cleanup } = fixture(`${DOCS}    ${field}\n`);
      try {
        expect(() => loadManifest(path)).toThrow(/at repository level/);
        expect(() => loadManifest(path)).toThrow(/move it under/);
      } finally {
        cleanup();
      }
    },
  );

  // `health` is optional, and the settings UI seeds an empty input for it. Blank
  // must therefore mean "not set", the way every other optional string in this
  // manifest normalizes — not "invalid", which would report a required-field
  // error for a field that is not required.
  it('normalizes a blank health to unset rather than rejecting it', () => {
    const yaml = `${DOCS}    service:\n      start: npm run dev\n      health: ""\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).repositories.docs!.service!.health).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('reads an optional service build; blank is unset; a non-string is rejected', () => {
    const at = (v: string) => `${DOCS}    service:\n      start: npm run dev\n      build: ${v}\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    for (const [v, want] of [['npm run -s build', 'npm run -s build'], ['""', undefined]] as const) {
      const { path, cleanup } = fixture(at(v));
      try {
        expect(loadManifest(path).repositories.docs!.service!.build).toBe(want);
      } finally {
        cleanup();
      }
    }
    const { path, cleanup } = fixture(at('42'));
    try {
      expect(() => loadManifest(path)).toThrow(/service\.build/);
    } finally {
      cleanup();
    }
  });

  it('reads an optional service reset; blank is unset; a non-string is rejected (arch:AC-32 decision 8)', () => {
    const at = (v: string) => `${DOCS}    service:\n      start: npm run dev\n      reset: ${v}\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    for (const [v, want] of [['npm run db:reset', 'npm run db:reset'], ['""', undefined]] as const) {
      const { path, cleanup } = fixture(at(v));
      try {
        expect(loadManifest(path).repositories.docs!.service!.reset).toBe(want);
      } finally {
        cleanup();
      }
    }
    const { path, cleanup } = fixture(at('42'));
    try {
      expect(() => loadManifest(path)).toThrow(/service\.reset/);
    } finally {
      cleanup();
    }
  });

  it('reads an optional service healthTimeoutSeconds: a whole number 1-3600; anything else is rejected', () => {
    const at = (v: string) => `${DOCS}    service:\n      start: npm run dev\n      healthTimeoutSeconds: ${v}\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    for (const v of [1, 600, 3600]) {
      const { path, cleanup } = fixture(at(String(v)));
      try {
        expect(loadManifest(path).repositories.docs!.service!.healthTimeoutSeconds).toBe(v);
      } finally {
        cleanup();
      }
    }
    const absent = fixture(`${DOCS}    service:\n      start: npm run dev\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`);
    try {
      expect(loadManifest(absent.path).repositories.docs!.service!.healthTimeoutSeconds).toBeUndefined();
    } finally {
      absent.cleanup();
    }
    for (const v of ['0', '-5', '1.5', '3601', '"60"', 'true']) {
      const { path, cleanup } = fixture(at(v));
      try {
        expect(() => loadManifest(path)).toThrow(/service\.healthTimeoutSeconds/);
      } finally {
        cleanup();
      }
    }
  });

  it('reads an optional service sandbox: host or inside; anything else is rejected', () => {
    const at = (v: string) => `${DOCS}    service:\n      start: npm run dev\n      sandbox: ${v}\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    for (const v of ['host', 'inside'] as const) {
      const { path, cleanup } = fixture(at(v));
      try {
        expect(loadManifest(path).repositories.docs!.service!.sandbox).toBe(v);
      } finally {
        cleanup();
      }
    }
    const absent = fixture(`${DOCS}    service:\n      start: npm run dev\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`);
    try {
      expect(loadManifest(absent.path).repositories.docs!.service!.sandbox).toBeUndefined();
    } finally {
      absent.cleanup();
    }
    for (const v of ['outside', 'true', '1']) {
      const { path, cleanup } = fixture(at(v));
      try {
        expect(() => loadManifest(path)).toThrow(/service\.sandbox must be one of: host, inside/);
      } finally {
        cleanup();
      }
    }
  });

  it('loads a repository with sandbox.setup next to a service with sandbox: host', () => {
    const yaml = `${DOCS}    sandbox:\n      setup: npm ci\n    service:\n      start: npm run dev\n      sandbox: host\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const repo = loadManifest(path).repositories.docs!;
      expect(repo.service!.sandbox).toBe('host');
      expect(repo.sandbox?.setup).toBe('npm ci');
    } finally {
      cleanup();
    }
  });

  it('refuses healthTimeoutSeconds at repository level and names where it goes', () => {
    const yaml = `${DOCS}    healthTimeoutSeconds: 60\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/runtime field "healthTimeoutSeconds" at repository level/);
    } finally {
      cleanup();
    }
  });

  it('still rejects a non-string health', () => {
    const yaml = `${DOCS}    service:\n      start: npm run dev\n      health: 42\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/service\.health/);
    } finally {
      cleanup();
    }
  });

  it('rejects a declared service with no start command', () => {
    const yaml = `${DOCS}    service:\n      ports:\n        - { name: http, env: PORT, default: 3000 }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/must declare either `start` \(a command\) or `docker`/);
    } finally {
      cleanup();
    }
  });

  it('tells the author to omit `service:` when a declared one has no ports', () => {
    const yaml = `${DOCS}    service:\n      start: npm run dev\n      ports: []\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/omit the whole/);
    } finally {
      cleanup();
    }
  });

  // You cannot bind to a port that does not exist.
  it('rejects a dependsOn edge targeting a repository with no service', () => {
    const yaml = `${VALID}  docs:\n    repoPath: ../docs\n`.replace(
      'target: backend',
      'target: docs',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/declares no service/);
    } finally {
      cleanup();
    }
  });
});

describe('repository enabled / draft', () => {
  const DRAFT = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  scratch:
    repoPath: ""
    enabled: false
`;

  it('accepts a disabled repository with a blank repoPath (draft)', () => {
    const { path, cleanup } = fixture(DRAFT);
    try {
      const repo = loadManifest(path).repositories.scratch!;
      expect(repo.repoPath).toBe('');
      expect(repo.enabled).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('defaults enabled to true when absent (back-compat)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).repositories.backend!.enabled).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('still requires repoPath when enabled is true (or absent)', () => {
    const yaml = DRAFT.replace('enabled: false', 'enabled: true');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/repoPath must be a non-empty string/);
    } finally {
      cleanup();
    }
  });

  it('accepts a disabled repository whose service is half-filled', () => {
    const yaml = `${DRAFT}    service:\n      start: ""\n      health: ""\n      ports: []\n      dependsOn: []\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const repo = loadManifest(path).repositories.scratch!;
      expect(repo.service!.start).toBe('');
      expect(repo.service!.ports).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('rejects a half-filled service once enabled is true', () => {
    const yaml = `${DRAFT.replace('enabled: false', 'enabled: true').replace('repoPath: ""', 'repoPath: "."')}    service:\n      start: ""\n      ports: []\n      dependsOn: []\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/service\.start must be a non-empty string/);
    } finally {
      cleanup();
    }
  });

  it('still rejects a non-string repoPath even when disabled', () => {
    const yaml = DRAFT.replace('repoPath: ""', 'repoPath: 42');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/repoPath must be a string/);
    } finally {
      cleanup();
    }
  });
});

describe('legacy `services:` manifests', () => {
  const LEGACY = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
services:
  backend:
    repoPath: ../backend
    start: npm run dev
    ports:
      - { name: http, env: PORT, default: 3000 }
    dependsOn: []
    hasMigrations: true
    signals: [api]
`;

  it('still loads, translating each entry into a repository with a service', () => {
    const { path, cleanup } = fixture(LEGACY);
    try {
      const be = loadManifest(path).repositories.backend!;
      expect(be.repoPath).toBe('../backend');
      expect(be.hasMigrations).toBe(true);
      expect(be.signals).toEqual(['api']);
      expect(be.service!.start).toBe('npm run dev');
      expect(be.service!.ports[0]!.default).toBe(3000);
    } finally {
      cleanup();
    }
  });

  it('reports a deprecation warning naming the fix', () => {
    const { path, cleanup } = fixture(LEGACY);
    try {
      const { warnings } = loadManifestWithDiagnostics(path);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/legacy `services:` key/);
    } finally {
      cleanup();
    }
  });

  it('reports no warning for a current manifest', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifestWithDiagnostics(path).warnings).toEqual([]);
    } finally {
      cleanup();
    }
  });

  // Never guess which key is authoritative.
  it('refuses a file carrying BOTH keys, naming the file', () => {
    const { path, cleanup } = fixture(`${LEGACY}repositories:\n  docs:\n    repoPath: ../docs\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/both `repositories:` and the legacy/);
      expect(() => loadManifest(path)).toThrow(path);
    } finally {
      cleanup();
    }
  });

  // An ordinary monorepo with two runnable processes: two legacy `services:`
  // entries at the same repoPath. This used to load fine; PR #32 briefly made
  // it a hard load-time failure (`assertDistinctRepoPaths`). Two repository
  // entries sharing a repoPath is the INTENDED shape now — the worktree slug
  // is per-ticket, not per-entry — so this must load end to end, migration
  // included.
  it('migrates two legacy entries sharing one repoPath into two repositories that still share it', () => {
    const yaml = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
services:
  api:
    repoPath: ../mono
    start: npm run api
    ports:
      - { name: http, env: PORT, default: 3000 }
    dependsOn: []
  web:
    repoPath: ../mono
    start: npm run web
    ports:
      - { name: http, env: PORT, default: 3001 }
    dependsOn: []
`;
    // `../mono` resolves against the manifest's folder: nest the manifest so a stray `mono` folder in the temp root never joins the test.
    const nested = fixture('');
    const dir = join(dirname(nested.path), 'cfg');
    mkdirSync(dir);
    const path = join(dir, 'karst.yml');
    writeFileSync(path, yaml);
    const cleanup = nested.cleanup;
    try {
      const { manifest, warnings } = loadManifestWithDiagnostics(path);
      expect(warnings).toHaveLength(1);
      expect(Object.keys(manifest.repositories)).toEqual(['api', 'web']);
      expect(manifest.repositories.api!.repoPath).toBe('../mono');
      expect(manifest.repositories.web!.repoPath).toBe('../mono');
      expect(manifest.repositories.api!.service!.start).toBe('npm run api');
      expect(manifest.repositories.web!.service!.start).toBe('npm run web');
    } finally {
      cleanup();
    }
  });
});

describe('repository signals', () => {
  it('defaults signals to [] when omitted (unclassified)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      const m = loadManifest(path);
      expect(m.repositories.backend!.signals).toEqual([]);
      expect(m.repositories.frontend!.signals).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('parses declared signal words', () => {
    const yaml = VALID.replace(
      '      dependsOn: []\n  frontend:',
      '      dependsOn: []\n    signals: [api, endpoint, migration]\n  frontend:',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).repositories.backend!.signals).toEqual([
        'api',
        'endpoint',
        'migration',
      ]);
    } finally {
      cleanup();
    }
  });

  it('throws when a signal is not a non-empty string', () => {
    const yaml = VALID.replace(
      '      dependsOn: []\n  frontend:',
      '      dependsOn: []\n    signals: [api, ""]\n  frontend:',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/signals/i);
    } finally {
      cleanup();
    }
  });

  it('throws when signals is not an array', () => {
    const yaml = VALID.replace(
      '      dependsOn: []\n  frontend:',
      '      dependsOn: []\n    signals: nope\n  frontend:',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/signals/i);
    } finally {
      cleanup();
    }
  });
});

describe('repository ship exclude', () => {
  /** Add a repository-level block after backend's `service.dependsOn: []`. */
  const withBackend = (extra: string): string =>
    VALID.replace('      dependsOn: []\n  frontend:', `      dependsOn: []\n${extra}  frontend:`);

  it('leaves ship undefined when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).repositories.backend!.ship).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses declared exclude pathspecs', () => {
    const { path, cleanup } = fixture(
      withBackend('    ship:\n      exclude: ["dist/**", "*.lock.json"]\n'),
    );
    try {
      expect(loadManifest(path).repositories.backend!.ship).toEqual({
        exclude: ['dist/**', '*.lock.json'],
      });
    } finally {
      cleanup();
    }
  });

  it('parses declared regenerate commands beside exclude', () => {
    const { path, cleanup } = fixture(
      withBackend('    ship:\n      exclude: ["dist/**"]\n      regenerate: ["npm run -s docs:covers"]\n'),
    );
    try {
      expect(loadManifest(path).repositories.backend!.ship).toEqual({
        exclude: ['dist/**'],
        regenerate: ['npm run -s docs:covers'],
      });
    } finally {
      cleanup();
    }
  });

  it('keeps a regenerate-only ship block and refuses a non-array regenerate', () => {
    const ok = fixture(withBackend('    ship:\n      regenerate: ["make gen"]\n'));
    try {
      expect(loadManifest(ok.path).repositories.backend!.ship).toEqual({ regenerate: ['make gen'] });
    } finally {
      ok.cleanup();
    }
    const bad = fixture(withBackend('    ship:\n      regenerate: nope\n'));
    try {
      expect(() => loadManifest(bad.path)).toThrow(/ship\.regenerate/i);
    } finally {
      bad.cleanup();
    }
  });

  it('parses owned paths on a regenerate entry and refuses an escaping path', () => {
    const ok = fixture(
      withBackend('    ship:\n      regenerate:\n        - { run: "make gen", paths: ["docs/COVERS.json", "docs/gen/"] }\n'),
    );
    try {
      expect(loadManifest(ok.path).repositories.backend!.ship).toEqual({
        regenerate: [{ run: 'make gen', paths: ['docs/COVERS.json', 'docs/gen'] }],
      });
    } finally {
      ok.cleanup();
    }
    const bad = fixture(withBackend('    ship:\n      regenerate:\n        - { run: "x", paths: ["../etc"] }\n'));
    try {
      expect(() => loadManifest(bad.path)).toThrow(/paths\[0\]/);
    } finally {
      bad.cleanup();
    }
  });

  it('drops an empty exclude list — the block is absent', () => {
    const { path, cleanup } = fixture(withBackend('    ship:\n      exclude: []\n'));
    try {
      expect(loadManifest(path).repositories.backend!.ship).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('throws when ship is not an object', () => {
    const { path, cleanup } = fixture(withBackend('    ship: nope\n'));
    try {
      expect(() => loadManifest(path)).toThrow(/ship must be an object/i);
    } finally {
      cleanup();
    }
  });

  it('throws when exclude is not an array', () => {
    const { path, cleanup } = fixture(withBackend('    ship:\n      exclude: nope\n'));
    try {
      expect(() => loadManifest(path)).toThrow(/ship\.exclude/i);
    } finally {
      cleanup();
    }
  });

  it('throws when an exclude entry is blank', () => {
    const { path, cleanup } = fixture(
      withBackend('    ship:\n      exclude: ["", "dist/**"]\n'),
    );
    try {
      expect(() => loadManifest(path)).toThrow(/ship\.exclude\[0\]/i);
    } finally {
      cleanup();
    }
  });

  it('refuses an exclude entry that already carries ":" pathspec magic', () => {
    const { path, cleanup } = fixture(
      withBackend('    ship:\n      exclude: [":(glob)dist/**"]\n'),
    );
    try {
      expect(() => loadManifest(path)).toThrow(/plain pathspec/i);
    } finally {
      cleanup();
    }
  });
});

describe('approaches', () => {
  const withApproaches = (block: string): string =>
    `${VALID}\napproaches:\n${block}`;

  it('defaults approaches to [] when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).approaches).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('parses approaches with a recommended flag', () => {
    const yaml = withApproaches(
      '  - { id: rpi, label: "Research → Plan → Implement", recommended: true }\n' +
      '  - { id: tdd, label: "TDD" }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches!).toHaveLength(2);
      expect(m.approaches![0]).toEqual({
        id: 'rpi',
        label: 'Research → Plan → Implement',
        recommended: true,
        enabled: true,
      });
      expect(m.approaches![1]!.recommended).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('throws on duplicate approach ids', () => {
    const yaml = withApproaches(
      '  - { id: rpi, label: A }\n  - { id: rpi, label: B }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/duplicate.*rpi|rpi.*duplicate/i);
    } finally {
      cleanup();
    }
  });

  it('throws when an approach is missing id or label', () => {
    const yaml = withApproaches('  - { label: "no id" }\n');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/id/i);
    } finally {
      cleanup();
    }
  });

  it('throws when more than one approach is recommended', () => {
    const yaml = withApproaches(
      '  - { id: a, label: A, recommended: true }\n' +
      '  - { id: b, label: B, recommended: true }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/recommended/i);
    } finally {
      cleanup();
    }
  });

  it('parses description and entrypoint when present', () => {
    const yaml = withApproaches(
      '  - { id: rpi, label: RPI, description: "when to use it", entrypoint: research }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches![0]).toEqual({
        id: 'rpi',
        label: 'RPI',
        description: 'when to use it',
        entrypoint: 'research',
        enabled: true,
      });
    } finally {
      cleanup();
    }
  });

  it('leaves description and entrypoint absent when omitted', () => {
    const yaml = withApproaches('  - { id: rpi, label: RPI }\n');
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches![0]).not.toHaveProperty('description');
      expect(m.approaches![0]).not.toHaveProperty('entrypoint');
    } finally {
      cleanup();
    }
  });

  it('parses a valid git source', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    source:\n' +
      '      type: git\n' +
      '      repo: "https://github.com/example/approach.git"\n' +
      '      ref: main\n' +
      '      include: ["prompts/", "approach.yml"]\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches![0]!.source).toEqual({
        type: 'git',
        repo: 'https://github.com/example/approach.git',
        ref: 'main',
        include: ['prompts/', 'approach.yml'],
      });
    } finally {
      cleanup();
    }
  });

  it('parses a valid npm source', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    source:\n' +
      '      type: npm\n' +
      '      package: "@example/approach"\n' +
      '      command: "npm install @example/approach"\n' +
      '      collect: ["dist/prompts/"]\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches![0]!.source).toEqual({
        type: 'npm',
        package: '@example/approach',
        command: 'npm install @example/approach',
        collect: ['dist/prompts/'],
      });
    } finally {
      cleanup();
    }
  });

  it('throws on an unknown source type', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    source:\n' +
      '      type: svn\n' +
      '      repo: whatever\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/type/i);
    } finally {
      cleanup();
    }
  });

  it('throws when a git source is missing include', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    source:\n' +
      '      type: git\n' +
      '      repo: "https://github.com/example/approach.git"\n' +
      '      ref: main\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/include/i);
    } finally {
      cleanup();
    }
  });

  it('parses a workflow phase list', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    workflow:\n' +
      '      - { name: research, command: "/rpi:research" }\n' +
      '      - { name: implement, description: "code it up" }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches![0]!.workflow).toEqual([
        { name: 'research', command: '/rpi:research' },
        { name: 'implement', description: 'code it up' },
      ]);
    } finally {
      cleanup();
    }
  });

  it('parses a workflow phase evidence output kind', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    workflow:\n' +
      '      - { name: plan, evidence: { outputKind: plan } }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).approaches![0]!.workflow).toEqual([
        { name: 'plan', evidence: { outputKind: 'plan' } },
      ]);
    } finally {
      cleanup();
    }
  });

  it('refuses an unknown evidence output kind, naming the path and the legal kinds', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    workflow:\n' +
      '      - { name: plan, evidence: { outputKind: blueprint } }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(
        /approaches\[0\]\.workflow\[0\]\.evidence\.outputKind must be one of plan\|research\|spec\|review\|meta\|script\|other/,
      );
    } finally {
      cleanup();
    }
  });

  it('refuses an evidence string, an empty evidence object and an unknown evidence key', () => {
    const cases = [
      '      - { name: plan, evidence: plan }\n',
      '      - { name: plan, evidence: {} }\n',
      '      - { name: plan, evidence: { outputKind: plan, extra: 1 } }\n',
    ];
    for (const phase of cases) {
      const yaml = withApproaches('  - id: rpi\n' + '    label: RPI\n' + '    workflow:\n' + phase);
      const { path, cleanup } = fixture(yaml);
      try {
        expect(() => loadManifest(path)).toThrow(/evidence/i);
      } finally {
        cleanup();
      }
    }
  });

  it('leaves a workflow phase without evidence with no evidence property', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' + '    label: RPI\n' + '    workflow:\n' + '      - { name: plan }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).approaches![0]!.workflow![0]!).not.toHaveProperty('evidence');
    } finally {
      cleanup();
    }
  });

  it('leaves workflow absent when omitted', () => {
    const yaml = withApproaches('  - { id: rpi, label: RPI }\n');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).approaches![0]).not.toHaveProperty('workflow');
    } finally {
      cleanup();
    }
  });

  it('throws when a workflow phase is missing name', () => {
    const yaml = withApproaches(
      '  - id: rpi\n' +
      '    label: RPI\n' +
      '    workflow:\n' +
      '      - { command: "/rpi:research" }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/name/i);
    } finally {
      cleanup();
    }
  });

  it('defaults enabled to true when omitted', () => {
    const yaml = withApproaches('  - { id: rpi, label: RPI }\n');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).approaches![0]!.enabled).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('preserves enabled: false', () => {
    const yaml = withApproaches('  - { id: rpi, label: RPI, enabled: false }\n');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).approaches![0]!.enabled).toBe(false);
    } finally {
      cleanup();
    }
  });

  it.each(['true', 'false'])('loads a retired limits.confirmGeneratedGraph: %s with one warning and drops the key', (value) => {
    const yaml = withApproaches(
      '  - id: karst-graph-engineering\n' +
      '    label: Dynamic Graph\n' +
      '    enabled: false\n' +
      '    graph:\n' +
      '      planner: { profile: expert, prompt: { artifact: skills/graph-planner/SKILL.md } }\n' +
      '      profiles:\n' +
      '        expert: { provider: claude, model: claude-opus-5, effort: high }\n' +
      '        worker: { provider: claude, model: claude-sonnet-5, effort: low }\n' +
      '      limits:\n' +
      `        confirmGeneratedGraph: ${value}\n` +
      '        maxParallel: 1\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const { manifest, warnings } = loadManifestWithDiagnostics(path);
      expect(warnings.filter((w) => w.includes('confirmGeneratedGraph'))).toHaveLength(1);
      expect(manifest.approaches![0]!.graph!.limits).not.toHaveProperty('confirmGeneratedGraph');
      expect(manifest.approaches![0]!.graph!.limits.maxParallel).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('parses a nested graph: block with defaults applied', () => {
    const yaml = withApproaches(
      '  - id: karst-graph-engineering\n' +
      '    label: Dynamic Graph\n' +
      '    enabled: false\n' +
      '    graph:\n' +
      '      planner: { profile: expert, prompt: { artifact: skills/graph-planner/SKILL.md } }\n' +
      '      profiles:\n' +
      '        expert: { provider: claude, model: claude-opus-5, effort: high }\n' +
      '        worker: { provider: claude, model: claude-sonnet-5, effort: low }\n' +
      '      commands:\n' +
      '        test: { command: npm, args: [test], cwd: repository, access: write, timeoutSeconds: 1800 }\n' +
      '      limits:\n' +
      '        maxParallel: 1\n' +
      '        maxNodeRuns: 40\n' +
      '        maxExpertRuns: 5\n' +
      '        maxReplans: 2\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      const g = m.approaches![0]!.graph!;
      expect(g.planner).toEqual({
        profile: 'expert',
        prompt: { artifact: 'skills/graph-planner/SKILL.md' },
      });
      expect(g.profiles.expert).toEqual({
        provider: 'claude',
        model: 'claude-opus-5',
        effort: 'high',
      });
      expect(g.commands.test).toEqual({
        command: 'npm',
        args: ['test'],
        cwd: 'repository',
        access: 'write',
        timeoutSeconds: 1800,
      });
      // Absent limit fields default to the packaged values; the fixture
      // itself configures maxParallel 1 explicitly, so it round-trips as 1
      // (the packaged default is 4 since the Slice-5 T7 concurrency flip).
      expect(g.limits).toMatchObject({
        maxParallel: 1,
        maxNodeRuns: 40,
        maxExpertRuns: 5,
        maxReplans: 2,
        maxActivations: 200,
        maxGraphWallSeconds: 86400,
        maxAggregateWorkspaceBytes: 21474836480,
      });
    } finally {
      cleanup();
    }
  });

  it('a graph: block on a non-built-in approach id validates and is inert', () => {
    const yaml = withApproaches(
      '  - id: my-custom-graph\n' +
      '    label: Custom Graph\n' +
      '    graph:\n' +
      '      limits: { maxParallel: 2 }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.approaches![0]!.graph!.limits.maxParallel).toBe(2);
    } finally {
      cleanup();
    }
  });

  it('refuses a file carrying both the flat shape and the nested graph: block', () => {
    const yaml = withApproaches(
      '  - id: karst-graph-engineering\n' +
      '    label: Dynamic Graph\n' +
      '    planner: { profile: expert }\n' +
      '    graph:\n' +
      '      limits: { maxParallel: 1 }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/both the nested "graph:" block and the hoisted "planner"/);
    } finally {
      cleanup();
    }
  });

  it('rejects an out-of-range graph limit at load, naming the field', () => {
    const yaml = withApproaches(
      '  - id: karst-graph-engineering\n' +
      '    label: Dynamic Graph\n' +
      '    graph:\n' +
      '      limits: { maxParallel: 9 }\n',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/graph\.limits\.maxParallel must be an integer between 1 and 8/);
    } finally {
      cleanup();
    }
  });
});

describe('agents', () => {
  it('defaults agents to {} when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).agents).toEqual({});
    } finally {
      cleanup();
    }
  });

  it('parses role-keyed agents', () => {
    const yaml = `${VALID}\nagents:\n  research: { role: research, command: "claude research" }\n  plan: { role: plan }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.agents!.research).toEqual({
        role: 'research',
        command: 'claude research',
        enabled: true,
      });
      expect(m.agents!.plan).toEqual({ role: 'plan', enabled: true });
    } finally {
      cleanup();
    }
  });

  it('throws when an agent is missing its role', () => {
    const yaml = `${VALID}\nagents:\n  research: { command: "x" }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/role/i);
    } finally {
      cleanup();
    }
  });

  it('loads a legacy agent entry with enabled defaulting to true', () => {
    const yaml = `${VALID}\nagents:\n  r: { role: research }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).agents!.r).toEqual({ role: 'research', enabled: true });
    } finally {
      cleanup();
    }
  });

  it('preserves enabled: false and promptPath', () => {
    const yaml = `${VALID}\nagents:\n  research: { role: research, enabled: false, promptPath: "agents/research.md" }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).agents!.research).toEqual({
        role: 'research',
        enabled: false,
        promptPath: 'agents/research.md',
      });
    } finally {
      cleanup();
    }
  });
});

describe('ticketing', () => {
  it("defaults to { provider: 'manual' } when omitted", () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).ticketing).toEqual({
        provider: 'manual',
        advanceOnShip: false,
        advanceOnStart: false,
        searchEnabled: true,
      });
    } finally {
      cleanup();
    }
  });

  it('parses a clickup provider with teamId and listId', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  teamId: "9001"\n  listId: "42"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).ticketing).toEqual({
        provider: 'clickup',
        teamId: '9001',
        listId: '42',
        advanceOnShip: false,
        advanceOnStart: false,
        searchEnabled: true,
      });
    } finally {
      cleanup();
    }
  });

  it('leaves teamId and listId absent when omitted', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const t = loadManifest(path).ticketing!;
      expect(t.provider).toBe('clickup');
      expect(t.advanceOnShip).toBe(false);
      expect(t).not.toHaveProperty('teamId');
      expect(t).not.toHaveProperty('listId');
    } finally {
      cleanup();
    }
  });

  it('defaults advanceOnShip to false', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).ticketing?.advanceOnShip).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('defaults searchEnabled to true', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).ticketing?.searchEnabled).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('parses an explicit searchEnabled: false', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  searchEnabled: false\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).ticketing?.searchEnabled).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('leaves syncSubtasks absent by default (off)', () => {
    const { path, cleanup } = fixture(`${VALID}\nticketing:\n  provider: clickup\n`);
    try {
      expect(loadManifest(path).ticketing?.syncSubtasks).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it.each(['off', 'link', 'full'])('parses syncSubtasks: %s', (mode) => {
    const { path, cleanup } = fixture(`${VALID}\nticketing:\n  provider: clickup\n  syncSubtasks: ${mode}\n`);
    try {
      expect(loadManifest(path).ticketing?.syncSubtasks).toBe(mode);
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown syncSubtasks value', () => {
    const { path, cleanup } = fixture(`${VALID}\nticketing:\n  provider: clickup\n  syncSubtasks: all\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/syncSubtasks must be 'off', 'link' or 'full'/);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-boolean searchEnabled', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  searchEnabled: "yes"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/searchEnabled must be a boolean/);
    } finally {
      cleanup();
    }
  });

  it('parses advanceOnShip and shipStatus', () => {
    const yaml =
      `${VALID}\nticketing:\n  provider: clickup\n  listId: "42"\n` +
      `  advanceOnShip: true\n  shipStatus: "in review"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).ticketing).toEqual({
        provider: 'clickup',
        listId: '42',
        advanceOnShip: true,
        shipStatus: 'in review',
        advanceOnStart: false,
        searchEnabled: true,
      });
    } finally {
      cleanup();
    }
  });

  it('rejects advanceOnShip without a shipStatus', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  advanceOnShip: true\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/shipStatus is required/);
    } finally {
      cleanup();
    }
  });

  it('normalizes an empty shipStatus to undefined', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  shipStatus: ""\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const t = loadManifest(path).ticketing!;
      expect(t.provider).toBe('clickup');
      expect(t).not.toHaveProperty('shipStatus');
    } finally {
      cleanup();
    }
  });

  it('rejects a blank shipStatus with advanceOnShip', () => {
    const yaml =
      `${VALID}\nticketing:\n  provider: clickup\n  advanceOnShip: true\n  shipStatus: "   "\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/shipStatus is required/);
    } finally {
      cleanup();
    }
  });

  it("rejects advanceOnShip on the 'manual' provider", () => {
    const yaml =
      `${VALID}\nticketing:\n  provider: manual\n  advanceOnShip: true\n  shipStatus: "done"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/requires a provider that can set status/);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-boolean advanceOnShip', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  advanceOnShip: "yes"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/advanceOnShip must be a boolean/);
    } finally {
      cleanup();
    }
  });

  it('parses advanceOnStart and startStatus', () => {
    const yaml =
      `${VALID}\nticketing:\n  provider: clickup\n  listId: "42"\n` +
      `  advanceOnStart: true\n  startStatus: "in dev"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).ticketing).toEqual({
        provider: 'clickup',
        listId: '42',
        advanceOnShip: false,
        advanceOnStart: true,
        startStatus: 'in dev',
        searchEnabled: true,
      });
    } finally {
      cleanup();
    }
  });

  it('does NOT require startStatus when advanceOnStart is true (falls back to a default)', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  advanceOnStart: true\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const t = loadManifest(path).ticketing!;
      expect(t.advanceOnStart).toBe(true);
      expect(t).not.toHaveProperty('startStatus');
    } finally {
      cleanup();
    }
  });

  it('normalizes an empty startStatus to undefined', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  startStatus: ""\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const t = loadManifest(path).ticketing!;
      expect(t.provider).toBe('clickup');
      expect(t).not.toHaveProperty('startStatus');
    } finally {
      cleanup();
    }
  });

  it("rejects advanceOnStart on the 'manual' provider", () => {
    const yaml = `${VALID}\nticketing:\n  provider: manual\n  advanceOnStart: true\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/requires a provider that can set status/);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-boolean advanceOnStart', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  advanceOnStart: "yes"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/advanceOnStart must be a boolean/);
    } finally {
      cleanup();
    }
  });

  it('throws on an unknown provider', () => {
    const yaml = `${VALID}\nticketing:\n  provider: jira\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/provider/i);
    } finally {
      cleanup();
    }
  });

  it('throws when teamId is present but not a non-empty string', () => {
    const yaml = `${VALID}\nticketing:\n  provider: clickup\n  teamId: ""\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/teamId/i);
    } finally {
      cleanup();
    }
  });

  it('throws when ticketing is not a mapping', () => {
    const yaml = `${VALID}\nticketing: nope\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/ticketing/i);
    } finally {
      cleanup();
    }
  });
});

describe('review', () => {
  it('is undefined when the block is absent', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).review).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('applies every default, including the findings lane ON at high severity', () => {
    const yaml = `${VALID}\nreview: {}\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).review).toEqual({
        maxFixAttempts: 3,
        stallTimeoutMinutes: 60,
        requireIndependentSignal: true,
        openChanges: false,
        findings: { enabled: true, blockingSeverity: 'high', maxFindings: 50 },
        stallDetection: { enabled: true, sameFileRounds: 5, repeatedFindingRounds: null },
        repositories: {},
      });
    } finally {
      cleanup();
    }
  });

  it('parses declared gates and a per-repository override', () => {
    const yaml =
      `${VALID}\nreview:\n  maxFixAttempts: 5\n  requireIndependentSignal: false\n` +
      `  gates:\n    - { name: lint, kind: script, script: lint }\n` +
      `  repositories:\n    backend: { gates: [{ name: lint, kind: script, script: lint:ci }] }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const review = loadManifest(path).review!;
      expect(review.maxFixAttempts).toBe(5);
      expect(review.requireIndependentSignal).toBe(false);
      expect(review.gates).toEqual([{ name: 'lint', kind: 'script', script: 'lint' }]);
      expect(review.repositories).toEqual({
        backend: { gates: [{ name: 'lint', kind: 'script', script: 'lint:ci' }] },
      });
    } finally {
      cleanup();
    }
  });

  // Validation is the point of this block: an unknown gate kind is refused
  // with the offending field named, not silently defaulted or dropped.
  it('refuses an unknown gate kind, naming the review field', () => {
    const yaml = `${VALID}\nreview:\n  gates:\n    - { name: x, kind: shell }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(
        /review.gates "x".kind must be one of: script, command/,
      );
    } finally {
      cleanup();
    }
  });

  // Cross-referenced against the manifest's own declared repositories —
  // `backend`/`frontend` are declared in `VALID`, `staging` is not.
  it('refuses a review.repositories entry naming an undeclared repository', () => {
    const yaml = `${VALID}\nreview:\n  repositories:\n    staging: { gates: [] }\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(
        /review.repositories "staging" is not a declared repository/,
      );
    } finally {
      cleanup();
    }
  });

  it('refuses a non-positive maxFixAttempts', () => {
    const yaml = `${VALID}\nreview:\n  maxFixAttempts: 0\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.maxFixAttempts/);
    } finally {
      cleanup();
    }
  });

  it('refuses a negative maxFixAttempts', () => {
    const yaml = `${VALID}\nreview:\n  maxFixAttempts: -1\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.maxFixAttempts/);
    } finally {
      cleanup();
    }
  });

  it('refuses a non-integer maxFixAttempts', () => {
    const yaml = `${VALID}\nreview:\n  maxFixAttempts: 1.5\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.maxFixAttempts/);
    } finally {
      cleanup();
    }
  });

  it('refuses a non-numeric maxFixAttempts', () => {
    const yaml = `${VALID}\nreview:\n  maxFixAttempts: "three"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.maxFixAttempts/);
    } finally {
      cleanup();
    }
  });

  it('refuses a non-boolean requireIndependentSignal', () => {
    const yaml = `${VALID}\nreview:\n  requireIndependentSignal: "yes"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.requireIndependentSignal/);
    } finally {
      cleanup();
    }
  });

  it('parses an explicit review.openChanges', () => {
    const yaml = `${VALID}\nreview:\n  openChanges: true\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifest(path).review!.openChanges).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('refuses a non-boolean review.openChanges', () => {
    const yaml = `${VALID}\nreview:\n  openChanges: "yes"\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.openChanges/);
    } finally {
      cleanup();
    }
  });

  it('refuses an unknown findings.blockingSeverity', () => {
    const yaml = `${VALID}\nreview:\n  findings:\n    blockingSeverity: urgent\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/review.findings.blockingSeverity/);
    } finally {
      cleanup();
    }
  });
});

describe('agentProvider', () => {
  it("defaults to 'claude' when omitted", () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).agentProvider).toBe('claude');
    } finally {
      cleanup();
    }
  });

  it("preserves an explicit 'codex' setting", () => {
    const { path, cleanup } = fixture(`${VALID}\nagentProvider: codex\n`);
    try {
      expect(loadManifest(path).agentProvider).toBe('codex');
    } finally {
      cleanup();
    }
  });

  it("preserves an explicit 'antigravity' setting", () => {
    const { path, cleanup } = fixture(`${VALID}\nagentProvider: antigravity\n`);
    try {
      expect(loadManifest(path).agentProvider).toBe('antigravity');
    } finally {
      cleanup();
    }
  });

  it("preserves an explicit 'opencode' setting", () => {
    const { path, cleanup } = fixture(`${VALID}\nagentProvider: opencode\n`);
    try {
      expect(loadManifest(path).agentProvider).toBe('opencode');
    } finally {
      cleanup();
    }
  });

  it("preserves an explicit 'opencode2' setting", () => {
    const { path, cleanup } = fixture(`${VALID}\nagentProvider: opencode2\n`);
    try {
      expect(loadManifest(path).agentProvider).toBe('opencode2');
    } finally {
      cleanup();
    }
  });

  it('throws on an invalid value', () => {
    const { path, cleanup } = fixture(`${VALID}\nagentProvider: gpt\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/agentProvider/i);
    } finally {
      cleanup();
    }
  });
});

describe('defaultEffort', () => {
  it('defaults to undefined when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).defaultEffort).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('preserves an explicit value', () => {
    const { path, cleanup } = fixture(`${VALID}\ndefaultEffort: high\n`);
    try {
      expect(loadManifest(path).defaultEffort).toBe('high');
    } finally {
      cleanup();
    }
  });

  it('normalizes a blank value to undefined', () => {
    const { path, cleanup } = fixture(`${VALID}\ndefaultEffort: '  '\n`);
    try {
      expect(loadManifest(path).defaultEffort).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('throws on a non-string value', () => {
    const { path, cleanup } = fixture(`${VALID}\ndefaultEffort: 42\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/defaultEffort/i);
    } finally {
      cleanup();
    }
  });
});

describe('worktreePathDisplay', () => {
  it('defaults to relative when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).worktreePathDisplay).toBe('relative');
    } finally {
      cleanup();
    }
  });

  it('parses an explicit absolute setting', () => {
    const { path, cleanup } = fixture(`${VALID}\nworktreePathDisplay: absolute\n`);
    try {
      expect(loadManifest(path).worktreePathDisplay).toBe('absolute');
    } finally {
      cleanup();
    }
  });

  it('throws on an invalid value', () => {
    const { path, cleanup } = fixture(`${VALID}\nworktreePathDisplay: sideways\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/worktreePathDisplay/i);
    } finally {
      cleanup();
    }
  });
});

describe('artifacts.maxAgeDays', () => {
  it('is absent by default (keep forever)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).artifacts).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses a positive whole number of days', () => {
    const { path, cleanup } = fixture(`${VALID}\nartifacts:\n  maxAgeDays: 30\n`);
    try {
      expect(loadManifest(path).artifacts).toEqual({ maxAgeDays: 30 });
    } finally {
      cleanup();
    }
  });

  it.each(['0', '1.5', 'soon'])('rejects maxAgeDays %s', (v) => {
    const { path, cleanup } = fixture(`${VALID}\nartifacts:\n  maxAgeDays: ${v}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/artifacts\.maxAgeDays/);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-mapping block', () => {
    const { path, cleanup } = fixture(`${VALID}\nartifacts: 5\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/artifacts must be a mapping/);
    } finally {
      cleanup();
    }
  });
});

describe('archiveDoneAfterDays', () => {
  it('defaults to 3 days when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).archiveDoneAfterDays).toBe(3);
    } finally {
      cleanup();
    }
  });

  it('parses an explicit delay', () => {
    const { path, cleanup } = fixture(`${VALID}\narchiveDoneAfterDays: 7\n`);
    try {
      expect(loadManifest(path).archiveDoneAfterDays).toBe(7);
    } finally {
      cleanup();
    }
  });

  it('throws on a non-number', () => {
    const { path, cleanup } = fixture(`${VALID}\narchiveDoneAfterDays: soon\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/archiveDoneAfterDays/);
    } finally {
      cleanup();
    }
  });

  it('throws on a fraction — the delay is counted in whole days', () => {
    const { path, cleanup } = fixture(`${VALID}\narchiveDoneAfterDays: 2.5\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/archiveDoneAfterDays/);
    } finally {
      cleanup();
    }
  });

  it('throws on 0 — the delay exists to prevent immediate archiving', () => {
    const { path, cleanup } = fixture(`${VALID}\narchiveDoneAfterDays: 0\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/archiveDoneAfterDays/);
    } finally {
      cleanup();
    }
  });

  it('throws on a negative delay', () => {
    const { path, cleanup } = fixture(`${VALID}\narchiveDoneAfterDays: -1\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/archiveDoneAfterDays/);
    } finally {
      cleanup();
    }
  });
});

describe('archivePlanningAfterDays', () => {
  const load = (extra: string) => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}\n`);
    try {
      return loadManifest(path);
    } finally {
      cleanup();
    }
  };
  it('defaults to 3 days when omitted', () => {
    expect(load('').archivePlanningAfterDays).toBe(3);
  });
  it('parses an explicit delay', () => {
    expect(load('archivePlanningAfterDays: 7').archivePlanningAfterDays).toBe(7);
  });
  it.each(['soon', '2.5', '0', '-1'])('throws on %s', (v) => {
    expect(() => load(`archivePlanningAfterDays: ${v}`)).toThrow(/archivePlanningAfterDays must be a positive whole number of days/);
  });
});

describe('agentBackends (AC-32: per-core, default host)', () => {
  const load = (extra: string) => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}\n`);
    try {
      return loadManifest(path);
    } finally {
      cleanup();
    }
  };

  it('is undefined when omitted (sessions run on the host)', () => {
    expect(load('').agentBackends).toBeUndefined();
  });

  it('parses a valid per-core map', () => {
    const m = load('agentBackends:\n  claude: sbx\n  codex: host\n  opencode: docker\n  opencode2: docker\n  agy: docker');
    expect(m.agentBackends).toEqual({ claude: 'sbx', opencode: 'docker', opencode2: 'docker', agy: 'docker' });
  });

  it.each([
    ['claude: docker', /agentBackends\.claude must be one of host, sbx/],
    ['codex: docker', /agentBackends\.codex must be one of host, sbx/],
    ['opencode: sbx', /agentBackends\.opencode must be one of host, docker/],
    ['opencode2: sbx', /agentBackends\.opencode2 must be one of host, docker/],
    ['agy: sbx', /agentBackends\.agy must be one of host, docker/],
    ['claude: Sbx', /agentBackends\.claude must be one of/],
    ['claude: true', /agentBackends\.claude must be one of/],
    ['gemini: sbx', /unknown core 'gemini'/],
  ])('throws ManifestError on %s', (entry, message) => {
    const { path, cleanup } = fixture(`${VALID}\nagentBackends:\n  ${entry}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(ManifestError);
      expect(() => loadManifest(path)).toThrow(message);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-map', () => {
    const { path, cleanup } = fixture(`${VALID}\nagentBackends: sbx\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/agentBackends must be a map/);
    } finally {
      cleanup();
    }
  });

  it('reads the legacy scalar as a fallback for the cores that support it', () => {
    expect(load('agentBackend: sbx').agentBackends).toEqual({ claude: 'sbx', codex: 'sbx' });
    expect(load('agentBackend: docker').agentBackends).toEqual({ opencode: 'docker', opencode2: 'docker', agy: 'docker' });
    expect(load('agentBackend: host').agentBackends).toBeUndefined();
  });

  it('a map entry wins over the legacy scalar', () => {
    expect(load('agentBackend: sbx\nagentBackends:\n  claude: host\n  opencode: docker').agentBackends)
      .toEqual({ codex: 'sbx', opencode: 'docker' });
  });

  it.each(['Sbx', 'true', '1'])('throws ManifestError on legacy agentBackend %s', (value) => {
    const { path, cleanup } = fixture(`${VALID}\nagentBackend: ${value}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/agentBackend must be one of host, sbx, docker/);
    } finally {
      cleanup();
    }
  });
});

describe('remotes (T1387: named SSH targets)', () => {
  const load = (extra: string) => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}\n`);
    try {
      return loadManifest(path);
    } finally {
      cleanup();
    }
  };

  const REMOTE = (over: string) => `remotes:
  devbox:
${over}`;

  const VALID_REMOTE = `    host: devbox.example.com
    user: karst
    port: 2222
    keyPath: "~/.ssh/id_ed25519"
    mode: direct
    remoteDir: /srv/karst
    allowHostServices: true`;

  it('is undefined when omitted', () => {
    expect(load('').remotes).toBeUndefined();
  });

  it('parses a valid remote and keeps every field', () => {
    expect(load(REMOTE(VALID_REMOTE)).remotes).toEqual({
      devbox: {
        host: 'devbox.example.com',
        user: 'karst',
        port: 2222,
        keyPath: '~/.ssh/id_ed25519',
        mode: 'direct',
        remoteDir: '/srv/karst',
        allowHostServices: true,
      },
    });
  });

  it('defaults allowHostServices to absent', () => {
    const remote = load(REMOTE(`    host: devbox.example.com
    user: karst
    mode: docker
    remoteDir: /srv/karst`)).remotes!.devbox!;
    expect(remote.allowHostServices).toBeUndefined();
  });

  it('accepts a bracketed IPv6 host and an absolute-form key path', () => {
    const remote = load(REMOTE(`    host: "[::1]"
    user: karst
    keyPath: ${homedir()}/.ssh/id_ed25519
    mode: direct
    remoteDir: /srv/karst`)).remotes!.devbox!;
    expect(remote.host).toBe('[::1]');
    expect(remote.keyPath).toBe(`${homedir()}/.ssh/id_ed25519`);
  });

  it.each([
    ['host: -oProxyCommand=evil', /remotes\.devbox\.host/],
    ['host: "bad host"', /remotes\.devbox\.host/],
    ['host: ""', /remotes\.devbox\.host/],
    ['user: Root', /remotes\.devbox\.user/],
    ['user: "a b"', /remotes\.devbox\.user/],
    ['port: 0', /remotes\.devbox\.port/],
    ['port: 70000', /remotes\.devbox\.port/],
    ['port: "22"', /remotes\.devbox\.port/],
    ['mode: tunnel', /remotes\.devbox\.mode/],
  ])('rejects %s', (line, message) => {
    const block = VALID_REMOTE.split('\n')
      .filter((l) => !l.trimStart().startsWith(line.split(':')[0]! + ':'))
      .join('\n');
    const { path, cleanup } = fixture(`${VALID}\n${REMOTE(`${block}\n    ${line}`)}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(ManifestError);
      expect(() => loadManifest(path)).toThrow(message);
    } finally {
      cleanup();
    }
  });

  it.each(['/', '//', '/.', '/home'])('rejects remoteDir %s', (remoteDir) => {
    const { path, cleanup } = fixture(`${VALID}\n${REMOTE(`    host: devbox.example.com
    user: karst
    mode: direct
    remoteDir: "${remoteDir}"`)}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/remotes\.devbox\.remoteDir/);
    } finally {
      cleanup();
    }
  });

  it.each(['/srv/karst', '/home/u/karst', '/srv/karst.v1'])('accepts remoteDir %s', (remoteDir) => {
    const { path, cleanup } = fixture(`${VALID}\n${REMOTE(`    host: devbox.example.com
    user: karst
    mode: direct
    remoteDir: ${remoteDir}`)}\n`);
    try {
      expect(loadManifest(path).remotes!.devbox!.remoteDir).toBe(remoteDir);
    } finally {
      cleanup();
    }
  });

  it.each([
    ['/srv/../etc', /remotes\.devbox\.remoteDir/],
    ['/srv/karst dir', /remotes\.devbox\.remoteDir/],
    ['/srv/karst;rm -rf /', /remotes\.devbox\.remoteDir/],
    ['/srv/./karst', /remotes\.devbox\.remoteDir/],
  ])('rejects a remoteDir of %s', (remoteDir, message) => {
    const { path, cleanup } = fixture(`${VALID}\n${REMOTE(`    host: devbox.example.com
    user: karst
    mode: direct
    remoteDir: "${remoteDir}"`)}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(message);
    } finally {
      cleanup();
    }
  });

  it.each([
    ['/etc/passwd', /remotes\.devbox\.keyPath/],
    ['~/.ssh/../id_ed25519', /remotes\.devbox\.keyPath/],
    ['~/.ssh/id ed25519', /remotes\.devbox\.keyPath/],
    ['~/.ssh/', /remotes\.devbox\.keyPath/],
    // The absolute form is only the user's own ~/.ssh/, not any dir with a .ssh segment.
    ['/etc/keys/.ssh/id_ed25519', /remotes\.devbox\.keyPath/],
    ['/tmp/.ssh/id_ed25519', /remotes\.devbox\.keyPath/],
    [`${homedir()}-other/.ssh/id_ed25519`, /remotes\.devbox\.keyPath/],
    [`${homedir()}/x/.ssh/id_ed25519`, /remotes\.devbox\.keyPath/],
  ])('rejects a keyPath of %s', (keyPath, message) => {
    const { path, cleanup } = fixture(`${VALID}\n${REMOTE(`    host: devbox.example.com
    user: karst
    mode: direct
    remoteDir: /srv/karst
    keyPath: "${keyPath}"`)}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(message);
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown remote field', () => {
    const { path, cleanup } = fixture(`${VALID}\n${REMOTE(`${VALID_REMOTE}\n    proxyCommand: evil`)}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/remotes\.devbox\.proxyCommand is not a known field/);
    } finally {
      cleanup();
    }
  });

  it('rejects an invalid remote name', () => {
    const { path, cleanup } = fixture(`${VALID}\nremotes:\n  Dev_Box:\n    host: devbox.example.com\n    user: karst\n    mode: direct\n    remoteDir: /srv/karst\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/invalid remote name 'Dev_Box'/);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-mapping remotes block', () => {
    const { path, cleanup } = fixture(`${VALID}\nremotes: devbox\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/remotes must be a mapping/);
    } finally {
      cleanup();
    }
  });

  const SSH = (core: string, name: string) => `${REMOTE(VALID_REMOTE)}\nagentBackends:\n  ${core}: ssh:${name}`;

  it('parses ssh:<name> for an SSH core when the remote is declared', () => {
    expect(load(SSH('claude', 'devbox')).agentBackends).toEqual({ claude: 'ssh:devbox' });
    expect(load(SSH('codex', 'devbox')).agentBackends).toEqual({ codex: 'ssh:devbox' });
  });

  it('rejects ssh:<name> on agy (no SSH core)', () => {
    expect(() => load(SSH('agy', 'devbox'))).toThrow(/agentBackends\.agy: ssh backend unsupported for agy/);
  });

  it('rejects an unknown remote and lists the declared ones', () => {
    expect(() => load(SSH('claude', 'missing'))).toThrow(
      /agentBackends\.claude: unknown remote 'missing' \(declared: devbox\)/,
    );
  });

  it('rejects ssh docker mode for claude and codex, and allows it for opencode', () => {
    const dockerRemote = REMOTE(`    host: devbox.example.com
    user: karst
    mode: docker
    remoteDir: /srv/karst`);
    const claude = fixture(`${VALID}\n${dockerRemote}\nagentBackends:\n  claude: ssh:devbox\n`);
    const codex = fixture(`${VALID}\n${dockerRemote}\nagentBackends:\n  codex: ssh:devbox\n`);
    const opencode = fixture(`${VALID}\n${dockerRemote}\nagentBackends:\n  opencode2: ssh:devbox\n`);
    try {
      expect(() => loadManifest(claude.path)).toThrow(/agentBackends\.claude: ssh docker mode supports only opencode, opencode2/);
      expect(() => loadManifest(codex.path)).toThrow(/agentBackends\.codex: ssh docker mode supports only opencode, opencode2/);
      expect(loadManifest(opencode.path).agentBackends).toEqual({ opencode2: 'ssh:devbox' });
    } finally {
      claude.cleanup();
      codex.cleanup();
      opencode.cleanup();
    }
  });
});

describe('agentSandbox (AC-31: opt-in, default off)', () => {
  it('is undefined when omitted (sessions stay prompted)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).agentSandbox).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses agentSandbox: true', () => {
    const { path, cleanup } = fixture(`${VALID}\nagentSandbox: true\n`);
    try {
      expect(loadManifest(path).agentSandbox).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean — a string "true" is a YAML typo', () => {
    const { path, cleanup } = fixture(`${VALID}\nagentSandbox: "true"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/agentSandbox must be a boolean/);
    } finally {
      cleanup();
    }
  });
});

describe('sandboxMemory (docker container memory overrides)', () => {
  const load = (extra: string) => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}`);
    try {
      return loadManifest(path).sandboxMemory;
    } finally {
      cleanup();
    }
  };
  const message = (extra: string): string => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}`);
    try {
      loadManifest(path);
      return '';
    } catch (err) {
      return (err as Error).message;
    } finally {
      cleanup();
    }
  };

  it('is undefined when omitted', () => {
    expect(load('')).toBeUndefined();
  });

  it('parses the sbx keys', () => {
    expect(load('sandboxMemory:\n  sbxMemory: 6g\n  sbxMinFree: 2g\n')).toEqual({ sbxMemory: '6g', sbxMinFree: '2g' });
  });

  it('parses every key', () => {
    expect(load('sandboxMemory:\n  interactiveMemory: 2g\n  interactiveReservation: 512m\n  gateMemory: 3G\n  gateReservation: 1536m\n')).toEqual({
      interactiveMemory: '2g', interactiveReservation: '512m', gateMemory: '3G', gateReservation: '1536m',
    });
  });

  it.each(['0g', '2gb', '-1g', '1.5g', '2', 'g'])('rejects %s', (bad) => {
    expect(message(`sandboxMemory:\n  gateMemory: "${bad}"`)).toMatch(/sandboxMemory\.gateMemory must be a Docker memory string/);
  });

  it('rejects a non-string value, a non-mapping and an unknown key', () => {
    expect(message('sandboxMemory:\n  gateMemory: 2')).toMatch(/sandboxMemory\.gateMemory must be/);
    expect(message('sandboxMemory: 4g')).toMatch(/sandboxMemory must be a mapping/);
    expect(message('sandboxMemory:\n  bogus: 2g')).toMatch(/sandboxMemory\.bogus is not a known key/);
  });
});

describe('debug', () => {
  it('is undefined when omitted (debug logging off)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).debug).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses debug: true', () => {
    const { path, cleanup } = fixture(`${VALID}\ndebug: true\n`);
    try {
      expect(loadManifest(path).debug).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('parses debug: false', () => {
    const { path, cleanup } = fixture(`${VALID}\ndebug: false\n`);
    try {
      expect(loadManifest(path).debug).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean — a string "true" is a YAML typo', () => {
    const { path, cleanup } = fixture(`${VALID}\ndebug: "true"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/debug must be a boolean/);
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean number', () => {
    const { path, cleanup } = fixture(`${VALID}\ndebug: 1\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/debug must be a boolean/);
    } finally {
      cleanup();
    }
  });
});

describe('closeDoneTerminalsWithTicket', () => {
  it('is undefined when omitted (done terminals stay on ticket close)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).closeDoneTerminalsWithTicket).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses closeDoneTerminalsWithTicket: true', () => {
    const { path, cleanup } = fixture(`${VALID}\ncloseDoneTerminalsWithTicket: true\n`);
    try {
      expect(loadManifest(path).closeDoneTerminalsWithTicket).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('parses closeDoneTerminalsWithTicket: false', () => {
    const { path, cleanup } = fixture(`${VALID}\ncloseDoneTerminalsWithTicket: false\n`);
    try {
      expect(loadManifest(path).closeDoneTerminalsWithTicket).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean — a string "true" is a YAML typo', () => {
    const { path, cleanup } = fixture(`${VALID}\ncloseDoneTerminalsWithTicket: "true"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /closeDoneTerminalsWithTicket must be a boolean/,
      );
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean number', () => {
    const { path, cleanup } = fixture(`${VALID}\ncloseDoneTerminalsWithTicket: 1\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /closeDoneTerminalsWithTicket must be a boolean/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('diffsInSourceControl', () => {
  it('is undefined when omitted (diffs open in the changes webview panel)', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).diffsInSourceControl).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses diffsInSourceControl: true', () => {
    const { path, cleanup } = fixture(`${VALID}\ndiffsInSourceControl: true\n`);
    try {
      expect(loadManifest(path).diffsInSourceControl).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('parses diffsInSourceControl: false', () => {
    const { path, cleanup } = fixture(`${VALID}\ndiffsInSourceControl: false\n`);
    try {
      expect(loadManifest(path).diffsInSourceControl).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean — a string "true" is a YAML typo', () => {
    const { path, cleanup } = fixture(`${VALID}\ndiffsInSourceControl: "true"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /diffsInSourceControl must be a boolean/,
      );
    } finally {
      cleanup();
    }
  });

  it('throws on a non-boolean number', () => {
    const { path, cleanup } = fixture(`${VALID}\ndiffsInSourceControl: 1\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /diffsInSourceControl must be a boolean/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('stopServersOnDone', () => {
  it('defaults to ask when absent', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).stopServersOnDone).toBe('ask');
    } finally {
      cleanup();
    }
  });

  it('parses stopServersOnDone: ask', () => {
    const { path, cleanup } = fixture(`${VALID}\nstopServersOnDone: ask\n`);
    try {
      expect(loadManifest(path).stopServersOnDone).toBe('ask');
    } finally {
      cleanup();
    }
  });

  it('parses stopServersOnDone: auto', () => {
    const { path, cleanup } = fixture(`${VALID}\nstopServersOnDone: auto\n`);
    try {
      expect(loadManifest(path).stopServersOnDone).toBe('auto');
    } finally {
      cleanup();
    }
  });

  it('parses stopServersOnDone: off', () => {
    const { path, cleanup } = fixture(`${VALID}\nstopServersOnDone: off\n`);
    try {
      expect(loadManifest(path).stopServersOnDone).toBe('off');
    } finally {
      cleanup();
    }
  });

  it('throws on an unknown value, naming ask, auto, and off', () => {
    const { path, cleanup } = fixture(`${VALID}\nstopServersOnDone: never\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /stopServersOnDone must be 'ask', 'auto', or 'off'/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('ticketLabelTemplate', () => {
  it('is undefined when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).ticketLabelTemplate).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses an explicit template string', () => {
    const { path, cleanup } = fixture(`${VALID}\nticketLabelTemplate: "{key} · {stage}"\n`);
    try {
      expect(loadManifest(path).ticketLabelTemplate).toBe('{key} · {stage}');
    } finally {
      cleanup();
    }
  });

  it('normalizes a blank template to undefined (falls back to default)', () => {
    const { path, cleanup } = fixture(`${VALID}\nticketLabelTemplate: "   "\n`);
    try {
      expect(loadManifest(path).ticketLabelTemplate).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('throws when the template is not a string', () => {
    const { path, cleanup } = fixture(`${VALID}\nticketLabelTemplate: 42\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/ticketLabelTemplate/i);
    } finally {
      cleanup();
    }
  });
});

describe('id (project identity)', () => {
  it('is undefined when omitted, so a legacy manifest still loads', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).id).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses an explicit project id', () => {
    const { path, cleanup } = fixture(`${VALID}\nid: karst-extension\n`);
    try {
      expect(loadManifest(path).id).toBe('karst-extension');
    } finally {
      cleanup();
    }
  });

  it('normalizes a blank id to undefined (falls back to a derived slug)', () => {
    const { path, cleanup } = fixture(`${VALID}\nid: "   "\n`);
    try {
      expect(loadManifest(path).id).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('trims surrounding whitespace so the slug matches across windows', () => {
    const { path, cleanup } = fixture(`${VALID}\nid: "  karst-extension  "\n`);
    try {
      expect(loadManifest(path).id).toBe('karst-extension');
    } finally {
      cleanup();
    }
  });

  it('throws when the id is not a string', () => {
    const { path, cleanup } = fixture(`${VALID}\nid: 42\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/id/i);
    } finally {
      cleanup();
    }
  });
});

describe('terminalNameTemplate', () => {
  it('is undefined when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).terminalNameTemplate).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('parses an explicit template string', () => {
    const { path, cleanup } = fixture(`${VALID}\nterminalNameTemplate: "Karst: {key}"\n`);
    try {
      expect(loadManifest(path).terminalNameTemplate).toBe('Karst: {key}');
    } finally {
      cleanup();
    }
  });

  it('normalizes a blank template to undefined (falls back to default)', () => {
    const { path, cleanup } = fixture(`${VALID}\nterminalNameTemplate: "   "\n`);
    try {
      expect(loadManifest(path).terminalNameTemplate).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('throws when the template is not a string', () => {
    const { path, cleanup } = fixture(`${VALID}\nterminalNameTemplate: 5\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/terminalNameTemplate/i);
    } finally {
      cleanup();
    }
  });
});

describe('artifact conventions', () => {
  it('is undefined when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).conventions).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('loads a fully configured section including a multiline description', () => {
    const { path, cleanup } = fixture(`${VALID}
conventions:
  commitMessage: "feat({repo}): {title} [{key}]"
  pullRequestTitle: "[{key}] {title}"
  pullRequestDescription: |
    ## Summary
    {description}

    Repository: {repo}
`);
    try {
      expect(loadManifest(path).conventions).toEqual({
        commitMessage: 'feat({repo}): {title} [{key}]',
        pullRequestTitle: '[{key}] {title}',
        pullRequestDescription: '## Summary\n{description}\n\nRepository: {repo}\n',
      });
    } finally {
      cleanup();
    }
  });

  it.each([
    ['commitMessage', '"chore({repo}): {title}"'],
    ['pullRequestTitle', '"[{key}] {title}"'],
    ['pullRequestDescription', '"Ticket: {id}"'],
  ])('allows %s to be configured independently', (field, value) => {
    const { path, cleanup } = fixture(`${VALID}\nconventions:\n  ${field}: ${value}\n`);
    try {
      expect(loadManifest(path).conventions).toEqual({ [field]: value.slice(1, -1) });
    } finally {
      cleanup();
    }
  });

  it('rejects a non-mapping section', () => {
    const { path, cleanup } = fixture(`${VALID}\nconventions: configured\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/conventions must be a mapping/);
    } finally {
      cleanup();
    }
  });

  it.each([
    ['commitMessage', '42', /conventions\.commitMessage must be a string/],
    ['pullRequestTitle', '"   "', /conventions\.pullRequestTitle.*blank/],
    ['pullRequestDescription', 'false', /conventions\.pullRequestDescription must be a string/],
  ])('rejects invalid %s values with the exact path', (field, value, error) => {
    const { path, cleanup } = fixture(`${VALID}\nconventions:\n  ${field}: ${value}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(error);
    } finally {
      cleanup();
    }
  });

  it('rejects unknown and malformed variables with the exact path', () => {
    const unknown = fixture(`${VALID}\nconventions:\n  pullRequestTitle: "{ticket}: {title}"\n`);
    try {
      expect(() => loadManifest(unknown.path)).toThrow(
        /conventions\.pullRequestTitle.*\{ticket\}/,
      );
    } finally {
      unknown.cleanup();
    }

    const malformed = fixture(`${VALID}\nconventions:\n  commitMessage: "fix: {title"\n`);
    try {
      expect(() => loadManifest(malformed.path)).toThrow(
        /conventions\.commitMessage.*malformed/,
      );
    } finally {
      malformed.cleanup();
    }
  });

  it('loads a branch template and a default type', () => {
    const { path, cleanup } = fixture(
      `${VALID}\nconventions:\n  branchName: "{type}/{key}-{title}"\n  defaultType: fix\n`,
    );
    try {
      expect(loadManifest(path).conventions).toEqual({
        branchName: '{type}/{key}-{title}',
        defaultType: 'fix',
      });
    } finally {
      cleanup();
    }
  });

  it.each([
    ['branchName: 42', /conventions\.branchName must be a string/],
    ['branchName: "   "', /conventions\.branchName.*blank/],
    ['branchName: "{repo}/{slug}"', /conventions\.branchName.*\{repo\}/],
    ['branchName: "karst/{slug"', /conventions\.branchName.*malformed/],
    ['branchName: "karst/{type}"', /conventions\.branchName.*\{slug\}/],
    ['defaultType: 7', /conventions\.defaultType must be a string/],
    ['defaultType: feature', /conventions\.defaultType must be one of/],
  ])('rejects %s', (line, error) => {
    const { path, cleanup } = fixture(`${VALID}\nconventions:\n  ${line}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(error);
    } finally {
      cleanup();
    }
  });

  it('rejects description outside the pull-request description', () => {
    const { path, cleanup } = fixture(
      `${VALID}\nconventions:\n  commitMessage: "{description}"\n`,
    );
    try {
      expect(() => loadManifest(path)).toThrow(
        /conventions\.commitMessage.*\{description\}/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('per-repository conventions', () => {
  // A one-repository manifest — VALID's own `repositories` map is replaced, not
  // merged, so these cases carry exactly the block under test.
  const ONLY_CONTRACT = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  contract:
    repoPath: ../contract
    conventions:
`;

  it('loads the overrides independently, one key at a time', () => {
    const { path, cleanup } = fixture(`${ONLY_CONTRACT}      pullRequestTitle: "feat: {title} [{key}]"\n`);
    try {
      expect(loadManifest(path).repositories.contract?.conventions).toEqual({
        pullRequestTitle: 'feat: {title} [{key}]',
      });
    } finally {
      cleanup();
    }
  });

  it('leaves conventions undefined when the repository omits the block', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).repositories.backend?.conventions).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('rejects a non-mapping block', () => {
    const { path, cleanup } = fixture(`
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  contract:
    repoPath: ../contract
    conventions: nope
`);
    try {
      expect(() => loadManifest(path)).toThrow(/repository "contract" conventions must be an object/);
    } finally {
      cleanup();
    }
  });

  it('rejects per-repo branchName with a clear message', () => {
    const { path, cleanup } = fixture(`${ONLY_CONTRACT}      branchName: "karst/{slug}"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /repository "contract" conventions\.branchName is not overridable per repository/,
      );
    } finally {
      cleanup();
    }
  });

  it('rejects per-repo defaultType with a clear message rather than ignoring it', () => {
    const { path, cleanup } = fixture(`${ONLY_CONTRACT}      defaultType: fix\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /repository "contract" conventions\.defaultType is not overridable per repository/,
      );
    } finally {
      cleanup();
    }
  });

  it('keeps a block that carries only an unmodeled key, so a save can preserve it', () => {
    const { path, cleanup } = fixture(`${ONLY_CONTRACT}      organizationPolicy: keep-me\n`);
    try {
      // `{}`, NOT undefined: the block must stay present for `write.ts` to
      // overlay its unmodeled keys (the global block behaves the same way).
      expect(loadManifest(path).repositories.contract?.conventions).toEqual({});
    } finally {
      cleanup();
    }
  });

  it.each([
    ['commitMessage: 42', /repository "contract" conventions\.commitMessage must be a string/],
    ['pullRequestTitle: "   "', /repository "contract" conventions\.pullRequestTitle.*blank/],
    [
      'pullRequestDescription: false',
      /repository "contract" conventions\.pullRequestDescription must be a string/,
    ],
  ])('rejects invalid %s values with the exact path', (line, error) => {
    const { path, cleanup } = fixture(`${ONLY_CONTRACT}      ${line}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(error);
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown variable and a malformed template at the exact path', () => {
    const unknown = fixture(`${ONLY_CONTRACT}      pullRequestTitle: "{ticket}: {title}"\n`);
    try {
      expect(() => loadManifest(unknown.path)).toThrow(
        /repository "contract" conventions\.pullRequestTitle.*\{ticket\}/,
      );
    } finally {
      unknown.cleanup();
    }

    const malformed = fixture(`${ONLY_CONTRACT}      commitMessage: "fix: {title"\n`);
    try {
      expect(() => loadManifest(malformed.path)).toThrow(
        /repository "contract" conventions\.commitMessage.*malformed/,
      );
    } finally {
      malformed.cleanup();
    }
  });

  it('rejects {description} outside the pull-request description', () => {
    const { path, cleanup } = fixture(`${ONLY_CONTRACT}      commitMessage: "{description}"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /repository "contract" conventions\.commitMessage.*\{description\}/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('notices channel', () => {
  it('reports inert keys as notices, not warnings', () => {
    const yaml = `${VALID}\nuat:\n  maxFixAttempts: 2\n  secrets: [STRIPE_KEY]\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const { notices, warnings } = loadManifestWithDiagnostics(path);
      expect(notices.some((n) => n.includes('uat.secrets'))).toBe(true);
      // Inactive is not the same claim as wrong.
      expect(warnings).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('warns when a uat.env value looks like a credential', () => {
    const yaml = `${VALID}\nuat:\n  env:\n    STRIPE_KEY: sk_live_abcdefghijklmnopqrstuvwx\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const { warnings } = loadManifestWithDiagnostics(path);
      expect(warnings.some((w) => w.includes('uat.env') && w.includes('uat.secrets'))).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('has no notices for a manifest declaring only wired keys', () => {
    const yaml = `${VALID}\nreview:\n  maxFixAttempts: 2\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(loadManifestWithDiagnostics(path).notices).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe('placeholder transforms in manifest templates', () => {
  it('accepts a valid transform in every template field', () => {
    const { path, cleanup } = fixture(
      `${VALID}\nticketLabelTemplate: "{key|slice:-4} — {title|truncate:40}"\n` +
      `terminalNameTemplate: "Karst: {key|slice:-4}"\n` +
      `conventions:\n  branchName: "karst/{type}/{key|slice:-4}"\n` +
      `  commitMessage: "{type}({scope}): {title} [{key|slice:-4}]"\n` +
      `  pullRequestTitle: "{title|truncate:60}"\n` +
      `  pullRequestDescription: "{description|default:No summary.}"\n`,
    );
    try {
      const manifest = loadManifest(path);
      expect(manifest.ticketLabelTemplate).toBe('{key|slice:-4} — {title|truncate:40}');
      expect(manifest.conventions?.branchName).toBe('karst/{type}/{key|slice:-4}');
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown transform in ticketLabelTemplate, naming the placeholder', () => {
    const { path, cleanup } = fixture(`${VALID}\nticketLabelTemplate: "{key|slize:-4}"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /ticketLabelTemplate contains unknown transform "slize" in "\{key\|slize:-4\}"/,
      );
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown transform in terminalNameTemplate', () => {
    const { path, cleanup } = fixture(`${VALID}\nterminalNameTemplate: "{key|nope}"\n`);
    try {
      expect(() => loadManifest(path)).toThrow(
        /terminalNameTemplate contains unknown transform "nope"/,
      );
    } finally {
      cleanup();
    }
  });

  it('rejects a malformed argument in conventions.branchName', () => {
    const { path, cleanup } = fixture(
      `${VALID}\nconventions:\n  branchName: "karst/{key|slice:x}"\n`,
    );
    try {
      expect(() => loadManifest(path)).toThrow(
        /conventions\.branchName has an invalid "slice" argument in "\{key\|slice:x\}": start must be an integer/,
      );
    } finally {
      cleanup();
    }
  });

  it('rejects a malformed argument in conventions.commitMessage', () => {
    const { path, cleanup } = fixture(
      `${VALID}\nconventions:\n  commitMessage: "{title|truncate:0}"\n`,
    );
    try {
      expect(() => loadManifest(path)).toThrow(
        /conventions\.commitMessage has an invalid "truncate" argument in "\{title\|truncate:0\}"/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('process assignments', () => {
  const WITH_PROCESSES = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  api:
    repoPath: ../api
agents:
  uat-author: { role: uat }
processes:
  uatTester:
    agent: uat-author
    agentName: My UAT Agent
    provider: codex
    model: gpt-5.6-sol
    instructions: Focus on API behavior.
    enabled: false
  review:
    provider: antigravity
  ticketAnalysis:
    provider: opencode
    model: gemini-2.5-pro
`;

  it('loads a processes block into the typed model', () => {
    const { path, cleanup } = fixture(WITH_PROCESSES);
    try {
      expect(loadManifest(path).processes).toEqual({
        uatTester: {
          agent: 'uat-author',
          agentName: 'My UAT Agent',
          provider: 'codex',
          model: 'gpt-5.6-sol',
          // The fixture declares a legacy `instructions:` — retired, so it is
          // dropped rather than typed (the load still succeeds; `inertKeys.ts`
          // reports it).
          // No preset is defined, so the legacy core fields became pins.
          pinned: true,
          enabled: false,
        },
        review: { provider: 'antigravity', pinned: true, enabled: true },
        ticketAnalysis: { provider: 'opencode', model: 'gemini-2.5-pro', pinned: true, enabled: true },
      });
    } finally {
      cleanup();
    }
  });

  it('leaves processes undefined when the block is absent', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).processes).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown process key, naming it and the closed vocabulary', () => {
    const yaml = WITH_PROCESSES.replace(
      '  review:\n    provider: antigravity',
      '  wibble:\n    provider: codex',
    );
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/processes "wibble" is not a known inside process/);
    } finally {
      cleanup();
    }
  });

  it('accepts an agent reference not declared in the agents block (a pool/file agent)', () => {
    const yaml = WITH_PROCESSES.replace('agent: uat-author', 'agent: description-improver');
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.processes?.uatTester?.agent).toBe('description-improver');
    } finally {
      cleanup();
    }
  });

  it('rejects an unknown provider, naming the field', () => {
    const yaml = WITH_PROCESSES.replace('provider: codex', 'provider: copilot');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/processes\.uatTester\.provider/);
    } finally {
      cleanup();
    }
  });

  it('rejects a malformed assignment, naming the field', () => {
    const yaml = WITH_PROCESSES.replace('    enabled: false', '    enabled: "yes"');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/processes\.uatTester\.enabled must be a boolean/);
    } finally {
      cleanup();
    }
  });
});

/**
 * A service whose process is a container: `docker:` replaces `start:` and is
 * validated with the same strictness — an author who cannot be told which image
 * to run, on which port inside the container, has nothing karst can spin.
 */
const DOCKER = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  db:
    repoPath: ../db
    service:
      docker:
        image: postgres:16
        containerPort: 5432
        env:
          POSTGRES_PASSWORD: dev
        volumes:
          - ./data:/var/lib/postgresql/data
        args: ['postgres', '-c', 'log_statement=all']
      ports:
        - { name: http, env: PORT, default: 5432 }
      dependsOn: []
`;

describe('loadManifest — docker services', () => {
  it('parses a docker service block', () => {
    const { path, cleanup } = fixture(DOCKER);
    try {
      const svc = loadManifest(path).repositories.db!.service!;
      expect(svc.start).toBe('');
      expect(svc.docker).toEqual({
        image: 'postgres:16',
        containerPort: 5432,
        env: { POSTGRES_PASSWORD: 'dev' },
        volumes: ['./data:/var/lib/postgresql/data'],
        args: ['postgres', '-c', 'log_statement=all'],
      });
    } finally {
      cleanup();
    }
  });

  it('defaults env/volumes/args to empty when omitted', () => {
    const yaml = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
  db:
    repoPath: ../db
    service:
      docker: { image: redis:7, containerPort: 6379 }
      ports:
        - { name: http, env: PORT, default: 6379 }
      dependsOn: []
`;
    const { path, cleanup } = fixture(yaml);
    try {
      const svc = loadManifest(path).repositories.db!.service!;
      expect(svc.docker).toEqual({
        image: 'redis:7',
        containerPort: 6379,
        env: {},
        volumes: [],
        args: [],
      });
    } finally {
      cleanup();
    }
  });

  it('rejects a service declaring neither start nor docker', () => {
    const yaml = DOCKER.replace(/      docker:[\s\S]*?      ports:/, '      ports:');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/must declare either `start` \(a command\) or `docker`/);
    } finally {
      cleanup();
    }
  });

  it('rejects a service declaring BOTH start and docker', () => {
    const yaml = DOCKER.replace('      docker:', '      start: npm run dev\n      docker:');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/never both/);
    } finally {
      cleanup();
    }
  });

  it('rejects a docker block without an image', () => {
    const yaml = DOCKER.replace('        image: postgres:16\n', '');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/service\.docker\.image/);
    } finally {
      cleanup();
    }
  });

  it('rejects a docker block without a container port', () => {
    const yaml = DOCKER.replace('        containerPort: 5432\n', '');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/service\.docker\.containerPort/);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-string env value', () => {
    const yaml = DOCKER.replace('POSTGRES_PASSWORD: dev', 'POSTGRES_PASSWORD: 5');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/service\.docker\.env\.POSTGRES_PASSWORD must be a string/);
    } finally {
      cleanup();
    }
  });

  it('rejects a volume that is not `src:dst`', () => {
    const yaml = DOCKER.replace('- ./data:/var/lib/postgresql/data', '- ./data');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/service\.docker\.volumes\[0\]/);
    } finally {
      cleanup();
    }
  });

  it('rejects `docker` at repository level, naming where it goes', () => {
    const yaml = DOCKER.replace('    service:\n      docker:', '    docker:\n      x:\n    service:\n      docker:');
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/runtime field "docker" at repository level/);
    } finally {
      cleanup();
    }
  });
});

describe('resilience', () => {
  it('defaults to retries 2, backoffMs 2000, empty fallbackModels when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      const m = loadManifest(path);
      expect(m.resilience).toEqual({ retries: 2, backoffMs: 2000, fallbackModels: [] });
    } finally {
      cleanup();
    }
  });

  it('accepts retries: 0 (meaning "no retry")', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  retries: 0\n`);
    try {
      const m = loadManifest(path);
      expect(m.resilience!.retries).toBe(0);
      expect(m.resilience!.backoffMs).toBe(2000);
      expect(m.resilience!.fallbackModels).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('throws on retries: 6 (exceeds max)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  retries: 6\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.retries/);
    } finally {
      cleanup();
    }
  });

  it('throws on retries: 1.5 (fraction)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  retries: 1.5\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.retries/);
    } finally {
      cleanup();
    }
  });

  it('throws on retries: -1 (negative)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  retries: -1\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.retries/);
    } finally {
      cleanup();
    }
  });

  it('throws on backoffMs: 60001 (exceeds max)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  backoffMs: 60001\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.backoffMs/);
    } finally {
      cleanup();
    }
  });

  it('throws on fallbackModels: "a" (not a list)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  fallbackModels: a\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.fallbackModels must be a list/);
    } finally {
      cleanup();
    }
  });

  it('throws on fallbackModels: [1] (non-string entry)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  fallbackModels:\n    - 1\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.fallbackModels entries must be strings/);
    } finally {
      cleanup();
    }
  });

  it('drops blank entries from fallbackModels', () => {
    const yaml = `${VALID}\nresilience:\n  fallbackModels:\n    - a\n    - ""\n    - "  "\n    - b\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      const m = loadManifest(path);
      expect(m.resilience!.fallbackModels).toEqual(['a', 'b']);
    } finally {
      cleanup();
    }
  });

  it('throws when resilience is an array (not a mapping)', () => {
    const { path, cleanup } = fixture(`${VALID}\nresilience:\n  - a\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience must be a mapping/);
    } finally {
      cleanup();
    }
  });

  it('throws on six fallback models (exceeds max)', () => {
    const yaml = `${VALID}\nresilience:\n  fallbackModels:\n    - a\n    - b\n    - c\n    - d\n    - e\n    - f\n`;
    const { path, cleanup } = fixture(yaml);
    try {
      expect(() => loadManifest(path)).toThrow(/resilience\.fallbackModels accepts at most 5/);
    } finally {
      cleanup();
    }
  });
});

describe('agentPresets', () => {
  /** Minimal manifest skeleton with `extra` spliced in above `repositories:`. */
  const withExtra = (extra: string): string => `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
${extra}
repositories:
  extention:
    repoPath: /repo
    hasMigrations: false
`;

  it('refuses a defaultAgentPreset that names nothing', () => {
    const { path, cleanup } = fixture(`
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
defaultAgentPreset: nope
repositories:
  extention:
    repoPath: /repo
    hasMigrations: false
`);
    try {
      expect(() => loadManifest(path)).toThrow(/defaultAgentPreset "nope" names no agent preset/);
    } finally {
      cleanup();
    }
  });

  it('accepts a defaultAgentPreset that names a defined preset', () => {
    const { path, cleanup } = fixture(`
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
agentPresets:
  fast:
    provider: opencode
    model: opencode-go/deepseek-v4-flash
defaultAgentPreset: fast
repositories:
  extention:
    repoPath: /repo
    hasMigrations: false
`);
    try {
      expect(loadManifest(path).defaultAgentPreset).toBe('fast');
    } finally {
      cleanup();
    }
  });

  // §6: a legacy flat preset keeps working and keeps meaning "this one bundle
  // applies everywhere" — the loader widens it to a slot on every capability.
  it('normalizes a legacy flat preset into a slot on every capability', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    provider: opencode
    model: opencode-go/deepseek-v4-flash
    effort: high
`));
    try {
      const preset = loadManifest(path).agentPresets!.fast!;
      expect(preset.label).toBeUndefined();
      expect(Object.keys(preset.slots).sort()).toEqual([...PRESET_CAPABILITIES].sort());
      for (const capability of PRESET_CAPABILITIES) {
        expect(preset.slots[capability]).toEqual({
          provider: 'opencode',
          model: 'opencode-go/deepseek-v4-flash',
          effort: 'high',
        });
      }
    } finally {
      cleanup();
    }
  });

  // §3: a preset is a sparse capability → slot matrix; an absent capability is
  // Inherit, never a guessed default.
  it('parses a per-capability preset with a label and sparse slots', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  smart:
    label: Smart
    slots:
      review: { provider: claude, model: sonnet-5 }
      prDescription: { provider: opencode, model: deepseek-flash-v4.1, effort: high }
      graphFast: { provider: opencode, model: mimo-2.5, effort: flash }
activeAgentPreset: smart
`));
    try {
      const m = loadManifest(path);
      expect(m.activeAgentPreset).toBe('smart');
      expect(m.defaultAgentPreset).toBeUndefined();
      const preset = m.agentPresets!.smart!;
      expect(preset.label).toBe('Smart');
      expect(preset.slots).toEqual({
        review: { provider: 'claude', model: 'sonnet-5' },
        prDescription: { provider: 'opencode', model: 'deepseek-flash-v4.1', effort: 'high' },
        graphFast: { provider: 'opencode', model: 'mimo-2.5', effort: 'flash' },
      });
      expect(preset.slots.implementation).toBeUndefined();
      expect(preset.slots.uatTester).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('refuses a slot under an unknown capability', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    slots:
      research: { provider: claude, model: m }
`));
    try {
      expect(() => loadManifest(path)).toThrow(
        /agentPresets\.fast\.slots has unknown capability "research"/,
      );
    } finally {
      cleanup();
    }
  });

  it('refuses an unknown provider in a slot', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    slots:
      review: { provider: gpt, model: m }
`));
    try {
      expect(() => loadManifest(path)).toThrow(
        /agentPresets\.fast\.slots\.review\.provider must be one of/,
      );
    } finally {
      cleanup();
    }
  });

  it('refuses a slot with no model', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    slots:
      review: { provider: claude }
`));
    try {
      expect(() => loadManifest(path)).toThrow(
        /agentPresets\.fast\.slots\.review\.model must be a non-empty string/,
      );
    } finally {
      cleanup();
    }
  });

  it('refuses a slot with a malformed model id', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    slots:
      review: { provider: claude, model: "has space" }
`));
    try {
      expect(() => loadManifest(path)).toThrow(
        /agentPresets\.fast\.slots\.review\.model is not a valid model id/,
      );
    } finally {
      cleanup();
    }
  });

  it('refuses a preset mixing the legacy flat block with slots', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    provider: claude
    model: m
    slots:
      review: { provider: claude, model: m }
`));
    try {
      expect(() => loadManifest(path)).toThrow(/declares both the legacy flat/);
    } finally {
      cleanup();
    }
  });

  it('refuses a preset that declares neither slots nor a legacy block', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast: {}
`));
    try {
      expect(() => loadManifest(path)).toThrow(/must define `slots:`/);
    } finally {
      cleanup();
    }
  });

  it('refuses a non-string label', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    label: 7
    slots:
      review: { provider: claude, model: m }
`));
    try {
      expect(() => loadManifest(path)).toThrow(/agentPresets\.fast\.label must be a string/);
    } finally {
      cleanup();
    }
  });

  it('refuses an activeAgentPreset that names nothing', () => {
    const { path, cleanup } = fixture(withExtra(`activeAgentPreset: nope`));
    try {
      expect(() => loadManifest(path)).toThrow(/activeAgentPreset "nope" names no agent preset/);
    } finally {
      cleanup();
    }
  });

  // §6: they name the same single active preset, so a file carrying both is
  // ambiguous and is refused rather than silently letting one win.
  it('refuses a manifest carrying both activeAgentPreset and defaultAgentPreset', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    provider: opencode
    model: m
activeAgentPreset: fast
defaultAgentPreset: fast
`));
    try {
      expect(() => loadManifest(path)).toThrow(
        /declares both `activeAgentPreset:` and the legacy `defaultAgentPreset:`/,
      );
    } finally {
      cleanup();
    }
  });

  // §6: `processes.<key>.preset` still works for one release, but says so.
  it('warns that a process preset key is deprecated while still loading it', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  fast:
    provider: opencode
    model: m
processes:
  review:
    preset: fast
`));
    try {
      const m = loadManifest(path);
      expect(m.processes?.review?.preset).toBe('fast');

      const { warnings } = loadManifestWithDiagnostics(path);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/`processes\.review\.preset` is deprecated/);
      expect(warnings[0]).toMatch(/`review` slot under `agentPresets`/);
    } finally {
      cleanup();
    }
  });

  it('emits no deprecation warning for a manifest without a process preset key', () => {
    const { path, cleanup } = fixture(withExtra(`
agentPresets:
  smart:
    label: Smart
    slots:
      review: { provider: claude, model: sonnet-5 }
activeAgentPreset: smart
`));
    try {
      expect(loadManifestWithDiagnostics(path).warnings).toEqual([]);
    } finally {
      cleanup();
    }
  });
});


describe('subtasks caps', () => {
  it('defaults to 2 per parent / 4 total when omitted', () => {
    const { path, cleanup } = fixture(VALID);
    try {
      expect(loadManifest(path).subtasks).toEqual({
        maxConcurrentPerParent: 2,
        maxConcurrentTotal: 4,
      });
    } finally {
      cleanup();
    }
  });

  it('parses explicit caps, with 0 meaning unlimited', () => {
    const { path, cleanup } = fixture(
      `${VALID}\nsubtasks:\n  maxConcurrentPerParent: 0\n  maxConcurrentTotal: 9\n`,
    );
    try {
      expect(loadManifest(path).subtasks).toEqual({
        maxConcurrentPerParent: 0,
        maxConcurrentTotal: 9,
      });
    } finally {
      cleanup();
    }
  });

  it('defaults a single omitted cap independently', () => {
    const { path, cleanup } = fixture(`${VALID}\nsubtasks:\n  maxConcurrentTotal: 7\n`);
    try {
      expect(loadManifest(path).subtasks).toEqual({
        maxConcurrentPerParent: 2,
        maxConcurrentTotal: 7,
      });
    } finally {
      cleanup();
    }
  });

  it.each([
    ['maxConcurrentPerParent: -1', /subtasks\.maxConcurrentPerParent must be a whole number/],
    ['maxConcurrentTotal: -3', /subtasks\.maxConcurrentTotal must be a whole number/],
    ['maxConcurrentPerParent: 1.5', /subtasks\.maxConcurrentPerParent must be a whole number/],
    ['maxConcurrentTotal: "4"', /subtasks\.maxConcurrentTotal must be a whole number/],
  ])('rejects %s', (line, pattern) => {
    const { path, cleanup } = fixture(`${VALID}\nsubtasks:\n  ${line}\n`);
    try {
      expect(() => loadManifest(path)).toThrow(pattern);
    } finally {
      cleanup();
    }
  });

  it('rejects a non-mapping subtasks block', () => {
    const { path, cleanup } = fixture(`${VALID}\nsubtasks: 3\n`);
    try {
      expect(() => loadManifest(path)).toThrow(/subtasks must be a mapping/);
    } finally {
      cleanup();
    }
  });

  it('treats a cap key with no value (null) as its default', () => {
    const { path, cleanup } = fixture(`${VALID}\nsubtasks:\n  maxConcurrentPerParent:\n  maxConcurrentTotal: 6\n`);
    try {
      expect(loadManifest(path).subtasks).toEqual({
        maxConcurrentPerParent: 2,
        maxConcurrentTotal: 6,
      });
    } finally {
      cleanup();
    }
  });
});


describe('multi-service repositories (service: shorthand vs services: map)', () => {
  const HEAD = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
repositories:
`;

  function load(body: string): Manifest {
    const { path, cleanup } = fixture(HEAD + body);
    try {
      return loadManifest(path);
    } finally {
      cleanup();
    }
  }

  /** One service in flow style, so the fixture's indentation cannot drift. */
  const svc = (start: string, port: number, extra = ''): string =>
    `{ start: ${start}, ports: [{ name: http, env: PORT, default: ${port} }]${extra} }`;

  /** A dependsOn edge in flow style. */
  const edge = (target: string, port: string, env: string): string =>
    `{ target: ${target}, port: ${port}, bind: [{ env: ${env}, template: "http://{host}:{port}" }] }`;

  it('parses the service: shorthand as one unit with no services map', () => {
    const m = load(`  api:
    repoPath: ../api
    service: ${svc('npm run dev', 3000)}
`);
    expect(m.repositories.api!.service!.start).toBe('npm run dev');
    expect(m.repositories.api!.services).toBeUndefined();
  });

  it('parses a services: map with one entry per named service and its cwd', () => {
    const m = load(`  monorepo:
    repoPath: ../mono
    services:
      api: { cwd: apps/api, start: npm run api, ports: [{ name: http, env: PORT, default: 3000 }] }
      web: ${svc('npm run web', 5173)}
`);
    expect(m.repositories.monorepo!.service).toBeUndefined();
    const services = m.repositories.monorepo!.services!;
    expect(Object.keys(services)).toEqual(['api', 'web']);
    expect(services.api!.cwd).toBe('apps/api');
    expect(services.api!.start).toBe('npm run api');
    expect(services.web!.cwd).toBeUndefined();
    expect(services.web!.ports[0]).toEqual({ name: 'http', env: 'PORT', default: 5173 });
  });

  it('rejects a repository that declares both service: and services:', () => {
    expect(() =>
      load(`  api:
    repoPath: ../api
    service: ${svc('npm run dev', 3000)}
    services:
      web: ${svc('npm run web', 5173)}
`),
    ).toThrow(/declares both `service:` and `services:`/);
  });

  it('rejects an invalid service name', () => {
    expect(() =>
      load(`  mono:
    repoPath: ../mono
    services:
      "bad/name": ${svc('npm run dev', 3000)}
`),
    ).toThrow(/invalid service name "bad\/name"/);
  });

  it('rejects an empty services map on an enabled repository', () => {
    expect(() =>
      load(`  mono:
    repoPath: ../mono
    services: {}
`),
    ).toThrow(/must declare at least one service/);
  });

  it.each([
    ['a parent-relative cwd', '../outside'],
    ['an embedded parent-relative cwd', 'apps/../../outside'],
    ['an absolute cwd', '/etc/app'],
  ])('rejects %s', (_label, cwd) => {
    expect(() =>
      load(`  mono:
    repoPath: ../mono
    services:
      api: { cwd: "${cwd}", start: npm run dev, ports: [{ name: http, env: PORT, default: 3000 }] }
`),
    ).toThrow(/must be a path relative to the repository root, without "\.\."/);
  });

  it('accepts repo/service, bare repo with one service, and the shorthand key as targets', () => {
    const m = load(`  mono:
    repoPath: ../mono
    services:
      db: ${svc('npm run db', 5432)}
      api: ${svc('npm run api', 3000, `, dependsOn: [${edge('mono/db', 'http', 'DB_URL')}]`)}
  solo:
    repoPath: ../solo
    services:
      only: ${svc('npm run only', 7000)}
  plain:
    repoPath: ../plain
    service: ${svc('npm run plain', 4000)}
  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('solo', 'http', 'ONLY_URL')}, ${edge('plain/plain', 'http', 'PLAIN_URL')}]`)}
`);
    expect(m.repositories.mono!.services!.api!.dependsOn[0]!.target).toBe('mono/db');
    expect(m.repositories.client!.service!.dependsOn.map((d) => d.target)).toEqual([
      'solo',
      'plain/plain',
    ]);
  });

  it.each([
    [
      'an unknown repository',
      `  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('ghost', 'http', 'X')}]`)}
`,
      /targets unknown repository "ghost"/,
    ],
    [
      'an unknown service of a known repository',
      `  mono:
    repoPath: ../mono
    services:
      api: ${svc('npm run api', 3000)}
  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('mono/nope', 'http', 'X')}]`)}
`,
      /targets unknown service "nope" on "mono" \(has: api\)/,
    ],
    [
      'the bare repo of a multi-service repository',
      `  mono:
    repoPath: ../mono
    services:
      api: ${svc('npm run api', 3000)}
      web: ${svc('npm run web', 5173)}
  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('mono', 'http', 'X')}]`)}
`,
      /targets "mono", which has 2 services \(api, web\)/,
    ],
    [
      'a repository that declares no service',
      `  docs:
    repoPath: ../docs
  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('docs', 'http', 'X')}]`)}
`,
      /targets "docs", which declares no service/,
    ],
    [
      'a service of a repository that declares no service',
      `  docs:
    repoPath: ../docs
  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('docs/site', 'http', 'X')}]`)}
`,
      /targets "docs", which declares no service/,
    ],
    [
      'a port slot the target service does not own',
      `  solo:
    repoPath: ../solo
    service: ${svc('npm run solo', 7000)}
  client:
    repoPath: ../client
    service: ${svc('npm run client', 8000, `, dependsOn: [${edge('solo', 'debug', 'X')}]`)}
`,
      /references port "debug" on "solo", which has no such port slot/,
    ],
    [
      'a self-dependency on the shorthand service',
      `  solo:
    repoPath: ../solo
    service: ${svc('npm run solo', 7000, `, dependsOn: [${edge('solo/solo', 'http', 'X')}]`)}
`,
      /targets its own service "solo" — a service cannot depend on itself/,
    ],
    [
      'a self-dependency on one service of a services map',
      `  mono:
    repoPath: ../mono
    services:
      api: ${svc('npm run api', 3000, `, dependsOn: [${edge('mono/api', 'http', 'X')}]`)}
`,
      /targets its own service "mono\/api" — a service cannot depend on itself/,
    ],
  ])('rejects a dependsOn to %s', (_label, body, message) => {
    expect(() => load(body)).toThrow(message);
  });

  it('accepts a dependency between sibling services of one repository', () => {
    const m = load(`  mono:
    repoPath: ../mono
    services:
      db: ${svc('npm run db', 5432)}
      api: ${svc('npm run api', 3000, `, dependsOn: [${edge('mono/db', 'http', 'DB_URL')}]`)}
`);
    expect(m.repositories.mono!.services!.api!.dependsOn).toHaveLength(1);
  });
});

describe('gate onResourceKill', () => {
  const gate = (v: string) => `${VALID}
uat:
  gates:
    - name: unit
      kind: script
      script: test
      onResourceKill: ${v}
`;
  it('parses a valid policy and rejects an unknown one', () => {
    const good = fixture(gate('host'));
    try {
      expect(loadManifest(good.path).uat?.gates?.[0]?.onResourceKill).toBe('host');
    } finally {
      good.cleanup();
    }
    const bad = fixture(gate('never'));
    try {
      expect(() => loadManifest(bad.path)).toThrow(/onResourceKill must be one of/);
    } finally {
      bad.cleanup();
    }
  });
});

describe('gate maxConcurrent', () => {
  const gate = (extra: string) => `${VALID}
uat:
  gates:
    - name: sast
      kind: command
      command: semgrep
${extra}`;
  const load = (extra: string) => {
    const f = fixture(gate(extra));
    try {
      return loadManifest(f.path);
    } finally {
      f.cleanup();
    }
  };
  it('parses a whole number >= 1', () => {
    expect(load('      maxConcurrent: 2\n').uat?.gates?.[0]?.maxConcurrent).toBe(2);
  });
  it('leaves the field absent when not set', () => {
    expect(load('').uat?.gates?.[0]).not.toHaveProperty('maxConcurrent');
  });
  it('parses timeoutMinutes as a whole number >= 1 and leaves it absent when not set', () => {
    expect(load('      timeoutMinutes: 60\n').uat?.gates?.[0]?.timeoutMinutes).toBe(60);
    expect(load('').uat?.gates?.[0]).not.toHaveProperty('timeoutMinutes');
  });
  it.each(['0', '-1', '1.5', '"2"', 'true'])('rejects timeoutMinutes %s with a ManifestError', (v) => {
    expect(() => load(`      timeoutMinutes: ${v}\n`)).toThrow(/timeoutMinutes must be a whole number >= 1/);
  });
  it.each(['0', '-1', '1.5', '"2"', 'true'])('rejects %s with a ManifestError', (v) => {
    expect(() => load(`      maxConcurrent: ${v}\n`)).toThrow(/maxConcurrent must be a whole number >= 1/);
  });
});

describe('sandboxLimits (sbx cpus, worker opt-out, gate slots)', () => {
  const run = (extra: string): { value?: unknown; error?: string } => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}`);
    try {
      return { value: loadManifest(path).sandboxLimits };
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      cleanup();
    }
  };

  it('is undefined when omitted or empty', () => {
    expect(run('').value).toBeUndefined();
    expect(run('sandboxLimits: {}\n').value).toBeUndefined();
  });

  it('parses every key, including gateSlots 0', () => {
    expect(run('sandboxLimits:\n  cpus: 3\n  workers: false\n  gateSlots: 0\n').value).toEqual({ cpus: 3, workers: false, gateSlots: 0 });
  });

  it.each([['cpus: 0'], ['cpus: 1.5'], ['cpus: "2"']])('rejects %s', (line) => {
    expect(run(`sandboxLimits:\n  ${line}\n`).error).toMatch(/sandboxLimits\.cpus must be a whole number/);
  });

  it('rejects a non-boolean workers, a negative gateSlots, an unknown key and a non-mapping', () => {
    expect(run('sandboxLimits:\n  workers: "no"\n').error).toMatch(/sandboxLimits\.workers must be a boolean/);
    expect(run('sandboxLimits:\n  gateSlots: -1\n').error).toMatch(/sandboxLimits\.gateSlots must be a whole number/);
    expect(run('sandboxLimits:\n  nope: 1\n').error).toMatch(/sandboxLimits\.nope is not a known key/);
    expect(run('sandboxLimits: 3\n').error).toMatch(/sandboxLimits must be a mapping/);
  });
});

describe('autopilot (auto-fix of ship-stage problems)', () => {
  const run = (extra: string): { value?: unknown; error?: string } => {
    const { path, cleanup } = fixture(`${VALID}\n${extra}`);
    try {
      return { value: loadManifest(path).autopilot };
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      cleanup();
    }
  };

  it('is undefined when omitted', () => {
    expect(run('').value).toBeUndefined();
  });

  it('defaults every key and stays disabled', () => {
    expect(run('autopilot: {}\n').value).toEqual({
      enabled: false,
      ci: { policy: 'auto', maxAttempts: 3, checks: [] },
      conflicts: { policy: 'auto', maxRounds: 2 },
    });
  });

  it('parses every key and de-duplicates the check names', () => {
    const yml = 'autopilot:\n  enabled: true\n  ci: { policy: auto, maxAttempts: 5, checks: [lint, " lint ", unit] }\n';
    expect(run(yml).value).toEqual({
      enabled: true,
      ci: { policy: 'auto', maxAttempts: 5, checks: ['lint', 'unit'] },
      conflicts: { policy: 'auto', maxRounds: 2 },
    });
  });

  it('parses the conflicts block', () => {
    expect((run('autopilot:\n  conflicts: { policy: ask, maxRounds: 4 }\n').value as { conflicts?: unknown } | undefined)?.conflicts).toEqual({ policy: 'ask', maxRounds: 4 });
  });

  it.each([
    ['autopilot: 3\n', /autopilot must be a mapping/],
    ['autopilot:\n  enabled: "yes"\n', /autopilot\.enabled must be a boolean/],
    ['autopilot:\n  nope: 1\n', /autopilot\.nope is not a known key/],
    ['autopilot:\n  conflicts: { policy: nope }\n', /autopilot\.conflicts\.policy must be 'auto' or 'ask'/],
    ['autopilot:\n  conflicts: { maxRounds: 0 }\n', /autopilot\.conflicts\.maxRounds must be a whole number/],
    ['autopilot:\n  conflicts: { maxRounds: 1.5 }\n', /autopilot\.conflicts\.maxRounds must be a whole number/],
    ['autopilot:\n  conflicts: { checks: [a] }\n', /autopilot\.conflicts\.checks is not a known key/],
    ['autopilot:\n  conflicts: [a]\n', /autopilot\.conflicts must be a mapping/],
    ['autopilot:\n  ci: { maxAttempts: 1.5 }\n', /autopilot\.ci\.maxAttempts must be a whole number/],
    ['autopilot:\n  ci: { checks: lint }\n', /autopilot\.ci\.checks must be a list/],
    ['autopilot:\n  ci: { checks: [""] }\n', /autopilot\.ci\.checks must hold non-empty strings/],
    ['autopilot:\n  ci: [a]\n', /autopilot\.ci must be a mapping/],
  ])('rejects %j', (yml, message) => {
    expect(run(yml).error).toMatch(message);
  });
});

describe('fixture() isolation from the host temp dir', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('a plain ../mono dir in the temp dir does not add warnings to a fixture manifest', () => {
    const yaml = `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
services:
  api:
    repoPath: ../mono
    start: npm run api
    ports:
      - { name: http, env: PORT, default: 3000 }
    dependsOn: []
  web:
    repoPath: ../mono
    start: npm run web
    ports:
      - { name: http, env: PORT, default: 3001 }
    dependsOn: []
`;
    // A fresh temp dir stands in for the host temp dir: the real one is never touched.
    const fresh = mkdtempSync(join(tmpdir(), 'karst-fixture-host-'));
    try {
      vi.stubEnv('TMPDIR', fresh);
      vi.stubEnv('TMP', fresh);
      vi.stubEnv('TEMP', fresh);
      mkdirSync(join(fresh, 'mono'));
      const { path, cleanup } = fixture(yaml);
      try {
        const { warnings } = loadManifestWithDiagnostics(path);
        expect(warnings).toHaveLength(1);
      } finally {
        cleanup();
      }
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe('skillPacks', () => {
  /** Minimal manifest skeleton with `extra` spliced in above `repositories:`. */
  const withExtra = (extra: string): string => `
host: localhost
portRange: [4000, 4999]
baselineBranch: develop
${extra}
repositories:
  extention:
    repoPath: /repo
    hasMigrations: false
`;

  it('leaves the field absent when the file declares none', () => {
    const { path, cleanup } = fixture(withExtra(''));
    try {
      expect(loadManifest(path).skillPacks).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('refuses a pack id that is not bundled (karst-browser is the only one today)', () => {
    const { path, cleanup } = fixture(
      withExtra('skillPacks:\n  karst-nope: { roles: [uatTester] }\n'),
    );
    try {
      expect(() => loadManifest(path)).toThrow(/unknown skill pack id "karst-nope"/);
    } finally {
      cleanup();
    }
  });

  it('loads the bundled karst-browser pack when the manifest grants it a role', () => {
    const { path, cleanup } = fixture(
      withExtra('skillPacks:\n  karst-browser: { roles: [uatTester] }\n'),
    );
    try {
      expect(loadManifest(path).skillPacks).toEqual({
        'karst-browser': { roles: ['uatTester'] },
      });
    } finally {
      cleanup();
    }
  });
});
