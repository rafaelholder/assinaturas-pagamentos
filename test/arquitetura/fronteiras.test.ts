import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('arquitetura hexagonal', () => {
  it('nenhuma dependência atravessa as fronteiras (dependency-cruiser)', () => {
    const saida = execFileSync(
      process.execPath,
      [
        'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
        'src',
        '--config',
        '.dependency-cruiser.cjs',
        '--output-type',
        'json',
      ],
      {
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024,
      },
    );
    const resultado = JSON.parse(saida) as {
      summary: { violations: { rule: { name: string }; from: string; to: string }[]; totalCruised: number };
    };
    expect(resultado.summary.totalCruised).toBeGreaterThan(20);
    expect(resultado.summary.violations.map((v) => `${v.rule.name}: ${v.from} -> ${v.to}`)).toEqual([]);
  });
});
