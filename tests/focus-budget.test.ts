import { describe, expect, test } from 'bun:test';
import { Kinship, type KinshipParrotInput } from '../src';

describe('focused wire budgets', () => {
  test('counts the complete JSON result including warnings, scope, escaped strings and UTF-8 at the exact byte', async () => {
    const unusual = 'a\u0000\b\t\n\u000b\f\r\u001f"\\\ud800-\udc00-é-家-🦜';
    const focus = { id: unusual, fatherId: 'absent', motherId: 'actual' };
    const actual = { id: 'actual', motherId: 'boundary-' + unusual };
    const child = { id: 'child-' + unusual, fatherId: focus.id };
    const source = {
      getByIds: (ids: readonly string[]) => [focus, actual].filter((bird) => ids.includes(bird.id)),
      getChildren: () => [child],
    };
    const options = { id: focus.id, depth: 1 };
    const result = await Kinship.focus(source, options);
    if (!result.ok) throw new Error('Expected a valid focused family.');
    expect(result.issues.map((issue) => issue.code)).toEqual(['UNRESOLVED_INDIVIDUAL']);
    expect(result.scope.boundaryParents).toHaveLength(1);
    const exactBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    expect(exactBytes).toBeGreaterThan(1024);
    expect(await Kinship.focus(source, { ...options, maxResultBytes: exactBytes })).toEqual(result);
    const below = await Kinship.focus(source, { ...options, maxResultBytes: exactBytes - 1 });
    expect(below).toMatchObject({ ok: false, issues: [{ code: 'FOCUS_RESULT_TOO_LARGE' }] });
    expect(below).not.toHaveProperty('graph');
    expect(Buffer.byteLength(JSON.stringify(below))).toBeLessThan(1024);
  });

  test('enforces the same byte ceiling on detailed validation failures', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => 'node-' + index + '-🐦'.repeat(5));
    const birds = ids.map((id, index) => ({ id, fatherId: ids[(index + 1) % ids.length]! }));
    const source = {
      getByIds: (batch: readonly string[]) => birds.filter((bird) => batch.includes(bird.id)),
      getChildren: (batch: readonly string[]) => birds.filter((bird) => batch.includes(bird.fatherId)),
    };
    const options = { id: ids[0]!, depth: 20 };
    const full = await Kinship.focus(source, options);
    expect(full).toMatchObject({ ok: false, issues: [{ code: 'PARENTAGE_CYCLE' }] });
    const byteLength = Buffer.byteLength(JSON.stringify(full));
    expect(byteLength).toBeGreaterThan(1024);
    expect(await Kinship.focus(source, { ...options, maxResultBytes: byteLength })).toEqual(full);
    expect(await Kinship.focus(source, { ...options, maxResultBytes: byteLength - 1 })).toMatchObject({
      ok: false,
      issues: [{ code: 'FOCUS_RESULT_TOO_LARGE' }],
    });
  });

  test('bounds the default 2,000-bird family and supports a larger explicit wire budget', async () => {
    const root = { id: '00000000-0000-4000-8000-000000000000' };
    const children = Array.from({ length: 1999 }, (_, index) => ({
      id: '10000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
      fatherId: root.id,
    }));
    const source = {
      getByIds: () => [root],
      getChildren: (_ids: readonly string[], limit: number) => children.slice(0, limit),
    };
    const options = { id: root.id, depth: 1 };
    const bounded = await Kinship.focus(source, options);
    expect(bounded).toMatchObject({ ok: false, issues: [{ code: 'FOCUS_RESULT_TOO_LARGE' }] });
    expect(bounded).not.toHaveProperty('graph');
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(1_048_576);
    const expanded = await Kinship.focus(source, { ...options, maxResultBytes: 8_388_608 });
    if (!expanded.ok) throw new Error('Expected the complete family under the explicit budget.');
    expect(expanded.graph.nodes).toHaveLength(3999);
    expect(Buffer.byteLength(JSON.stringify(expanded))).toBeGreaterThan(1_048_576);
    expect(Buffer.byteLength(JSON.stringify(expanded))).toBeLessThanOrEqual(8_388_608);
  });

  test('preserves a compact domain error from an otherwise oversized family', async () => {
    const rows = [
      ...Array.from({ length: 300 }, (_, index) => ({ id: `child-${index}`, fatherId: 'root' })),
      { id: 'z-last', motherId: 'root' },
    ];
    const result = await Kinship.focus(
      { getByIds: () => [{ id: 'root' }], getChildren: () => rows },
      { id: 'root', depth: 1, maxResultBytes: 1024 },
    );
    expect(result).toMatchObject({
      ok: false,
      issues: [{ code: 'PARENT_ROLE_CONFLICT', individualId: 'z-last' }],
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
  });

  test('rejects invalid budgets and oversized focus IDs before a source read', async () => {
    const source = {
      getByIds() {
        throw new Error('unexpected source read');
      },
      getChildren() {
        throw new Error('unexpected source read');
      },
    };
    const result = await Promise.all([
      ...[0, 1023, 1024.5, 8_388_609, Infinity, NaN].map((maxResultBytes) =>
        Kinship.focus(source, { id: 'bird', depth: 0, maxResultBytes }),
      ),
      ...['🦜'.repeat(65), '家'.repeat(86), 'x'.repeat(257), 'x'.repeat(1_000_000)].map((id) =>
        Kinship.focus(source, { id, depth: 0, maxResultBytes: 1024 }),
      ),
    ]);
    result.forEach((failure) => {
      expect(failure).toMatchObject({ ok: false, issues: [{ code: 'INVALID_INPUT' }] });
      expect(Buffer.byteLength(JSON.stringify(failure))).toBeLessThan(1024);
    });
    const id = '🦜'.repeat(64);
    const accepted = await Kinship.focus({ getByIds: () => [{ id }], getChildren: () => [] }, { id, depth: 0 });
    expect(accepted.ok).toBe(true);
  });

  test('checks raw adapter identities and parent references before building issue messages or a graph', async () => {
    const oversized = 'private-ring-' + '界'.repeat(20_000);
    const rows: KinshipParrotInput[] = [
      { id: oversized, fatherId: 'focus' },
      { id: 'child', fatherId: 'focus', motherId: oversized },
      { id: 'child', fatherId: oversized, motherId: 'focus' },
    ];
    await Promise.all(
      rows.map(async (row, index) => {
        const failure = await Kinship.focus(
          {
            getByIds: () => [{ id: 'focus' }],
            getChildren: () => [row],
          },
          { id: 'focus', depth: 1 },
        );
        expect(failure).toMatchObject({
          ok: false,
          issues: [{ code: index === 0 ? 'INVALID_INDIVIDUAL_ID' : 'INVALID_PARENT_ID' }],
        });
        expect(JSON.stringify(failure)).not.toContain('private-ring-');
        expect(Buffer.byteLength(JSON.stringify(failure))).toBeLessThan(1024);
      }),
    );
    // Bulk input remains compatible with 0.2.1 and callers' existing import limits.
    const bulk = new Kinship([{ id: 'a'.repeat(257) }]).build();
    expect(bulk.ok).toBe(true);
  });
});
