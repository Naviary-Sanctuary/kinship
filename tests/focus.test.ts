import { describe, expect, test } from 'bun:test';
import { Kinship, type KinshipParrotInput } from '../src';

class IndexedPedigreeSource {
  readonly birds = new Map<string, KinshipParrotInput>();
  readonly children = new Map<string, KinshipParrotInput[]>();
  readonly idRequests: string[][] = [];
  readonly childRequests: { parentIds: readonly string[]; limit: number }[] = [];

  constructor(records: readonly KinshipParrotInput[]) {
    records.forEach((bird) => {
      this.birds.set(bird.id, bird);
      [bird.fatherId, bird.motherId].forEach((id) => {
        if (!id) return;
        const siblings = this.children.get(id) ?? [];
        siblings.push(bird);
        this.children.set(id, siblings);
      });
    });
  }

  getByIds(ids: readonly string[]) {
    this.idRequests.push([...ids]);
    return ids.flatMap((id) => this.birds.get(id) ?? []);
  }

  getChildren(parentIds: readonly string[], limit: number) {
    this.childRequests.push({ parentIds, limit });
    const matches = new Map(parentIds.flatMap((id) => this.children.get(id) ?? []).map((bird) => [bird.id, bird]));
    return [...matches.values()].slice(0, limit);
  }
}

describe('Kinship.focus', () => {
  const family = [
    { id: 'focus', fatherId: 'dad', motherId: 'missing' },
    { id: 'dad', fatherId: 'grandfather' },
    { id: 'grandfather' },
    { id: 'sibling', fatherId: 'dad' },
    { id: 'child-a', fatherId: 'focus', motherId: 'coparent' },
    { id: 'child-b', fatherId: 'focus', motherId: 'coparent' },
    { id: 'coparent', motherId: 'outside' },
    { id: 'outside' },
    { id: 'grandchild', fatherId: 'child-a' },
  ];

  test('loads only the focus at depth zero and reports unqueried parent links without missing-record warnings', async () => {
    const source = new IndexedPedigreeSource(family);
    const result = await Kinship.focus(source, { id: 'focus', depth: 0, maxIndividuals: 1 });

    if (!result.ok) throw new Error('Expected a focused graph.');
    expect(result.graph.schemaVersion).toBe(1);
    expect(result.graph.nodes).toMatchObject([{ kind: 'individual', individualId: 'focus', lineageDepth: 0 }]);
    expect(result.graph.edges).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(result.scope).toEqual({
      id: 'focus',
      depth: 0,
      boundaryParents: [
        { individualId: 'focus', field: 'fatherId', parentId: 'dad' },
        { individualId: 'focus', field: 'motherId', parentId: 'missing' },
      ],
    });
    expect(source.idRequests).toEqual([['focus']]);
    expect(source.childRequests).toEqual([]);
  });

  test('keeps descendant family junctions and distinguishes omitted parents from a failed lookup', async () => {
    const source = new IndexedPedigreeSource(family);
    const result = await Kinship.focus(source, { id: 'focus', depth: 1 });

    if (!result.ok) throw new Error('Expected a focused graph.');
    const individuals = result.graph.nodes.filter((node) => node.kind === 'individual');
    expect(individuals.map((node) => node.individualId).sort()).toEqual([
      'child-a',
      'child-b',
      'coparent',
      'dad',
      'focus',
      'missing',
    ]);
    expect(individuals.find((node) => node.individualId === 'missing')?.resolution).toBe('unresolved');
    expect(individuals.find((node) => node.individualId === 'coparent')?.resolution).toBe('resolved');
    expect(result.issues.map(({ code, individualId }) => [code, individualId])).toEqual([
      ['UNRESOLVED_INDIVIDUAL', 'missing'],
    ]);
    expect(result.scope.boundaryParents).toContainEqual({
      individualId: 'dad',
      field: 'fatherId',
      parentId: 'grandfather',
    });
    const childNodes = individuals.filter((node) => ['child-a', 'child-b'].includes(node.individualId));
    const links = result.graph.edges.filter(
      (edge) => edge.kind === 'child' && childNodes.some((node) => node.id === edge.targetNodeId),
    );
    expect(links).toHaveLength(2);
    expect(new Set(links.map((edge) => edge.sourceNodeId)).size).toBe(1);
    expect(result.graph.nodes.find((node) => node.id === links[0]?.sourceNodeId)).toMatchObject({
      missingParentRoles: [],
    });
    expect(source.childRequests.map(({ parentIds }) => parentIds)).toEqual([['focus']]);
    expect(source.idRequests.flat()).not.toContain('grandfather');
    expect(source.idRequests.flat()).not.toContain('outside');
  });

  test('does the same bounded source work when 10,000 unrelated birds and a separate cycle exist', async () => {
    const small = new IndexedPedigreeSource(family);
    const large = new IndexedPedigreeSource([
      ...family,
      { id: 'cycle-1', fatherId: 'cycle-2' },
      { id: 'cycle-2', fatherId: 'cycle-1' },
      ...Array.from({ length: 10_000 }, (_, i) => ({ id: 'unrelated-' + i })),
    ]);
    const options = { id: 'focus', depth: 2, maxIndividuals: 12 };
    const first = await Kinship.focus(small, options);
    const second = await Kinship.focus(large, options);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(large.idRequests).toEqual(small.idRequests);
    expect(large.childRequests).toEqual(small.childRequests);
    expect(large.childRequests).toHaveLength(2);
    expect(large.childRequests.at(-1)?.parentIds.slice().sort()).toEqual(['child-a', 'child-b']);
    expect(large.childRequests.every(({ limit }) => limit > 0 && limit <= options.maxIndividuals + 1)).toBe(true);
  });

  test('counts an individual once when reachable at multiple depths and produces deterministic output', async () => {
    const collapsed = [
      { id: 'focus' },
      { id: 'first', fatherId: 'focus' },
      { id: 'second', fatherId: 'focus', motherId: 'first' },
    ];
    const forward = new IndexedPedigreeSource(collapsed);
    const reversed = new IndexedPedigreeSource([...collapsed].reverse());
    const options = { id: 'focus', depth: 2, maxIndividuals: 3 };
    const result = await Kinship.focus(forward, options);
    if (!result.ok) throw new Error('Expected the three-individual budget to suffice.');
    expect(result.graph.nodes.filter((node) => node.kind === 'individual')).toHaveLength(3);
    expect(result.issues).toEqual([]);
    expect(await Kinship.focus(reversed, options)).toEqual(result);
  });

  test('expands parents reachable by a shorter path even when they also occur at the depth boundary', async () => {
    const records = [
      { id: 'focus', fatherId: 'dad', motherId: 'mom' },
      { id: 'dad', motherId: 'mom' },
      { id: 'mom', fatherId: 'grand' },
      { id: 'grand', fatherId: 'great' },
      { id: 'great' },
    ];
    const result = await Kinship.focus(new IndexedPedigreeSource(records), { id: 'focus', depth: 2 });
    if (!result.ok) throw new Error('Expected a focused graph.');
    expect(
      result.graph.nodes
        .filter((node) => node.kind === 'individual')
        .map((node) => node.individualId)
        .sort(),
    ).toEqual(['dad', 'focus', 'grand', 'mom']);
    expect(result.scope.boundaryParents).toEqual([{ individualId: 'grand', field: 'fatherId', parentId: 'great' }]);
    expect(result.issues).toEqual([]);
  });

  test('distinguishes an unknown focus from a cycle in the requested family', async () => {
    const source = new IndexedPedigreeSource([
      { id: 'A', fatherId: 'B' },
      { id: 'B', fatherId: 'A' },
    ]);
    const missing = await Kinship.focus(source, { id: 'a', depth: 1 });
    expect(missing).toMatchObject({ ok: false, issues: [{ code: 'FOCUS_NOT_FOUND' }] });
    expect(missing).not.toHaveProperty('graph');
    expect(source.childRequests).toHaveLength(0);
    const cyclic = await Kinship.focus(source, { id: 'A', depth: 3 });
    expect(cyclic.ok).toBe(false);
    expect(cyclic.issues.map(({ code }) => code)).toContain('PARENTAGE_CYCLE');
    expect(cyclic).not.toHaveProperty('graph');
  });

  test('keeps contradictory observed roles visible when the shared parent record itself is missing', async () => {
    const result = await Kinship.focus(
      new IndexedPedigreeSource([
        { id: 'focus', fatherId: 'missing', motherId: 'mom' },
        { id: 'mom', motherId: 'missing' },
      ]),
      { id: 'focus', depth: 1 },
    );
    expect(result.ok).toBe(false);
    expect(result.issues.map(({ code }) => code)).toContain('PARENT_ROLE_CONFLICT');
    expect(result).not.toHaveProperty('graph');
  });

  test('enforces the node budget for children, structural co-parents, and unresolved individuals', async () => {
    const wide = new IndexedPedigreeSource([
      { id: 'focus' },
      ...Array.from({ length: 20 }, (_, i) => ({ id: String(i), fatherId: 'focus' })),
    ]);
    const support = new IndexedPedigreeSource([
      { id: 'focus' },
      { id: 'child', fatherId: 'focus', motherId: 'coparent' },
      { id: 'coparent' },
    ]);
    const missing = new IndexedPedigreeSource([{ id: 'focus', fatherId: 'missing', motherId: 'also-missing' }]);
    const results = await Promise.all(
      [wide, support, missing].map((source) => Kinship.focus(source, { id: 'focus', depth: 1, maxIndividuals: 2 })),
    );
    results.forEach((result) => {
      expect(result.ok).toBe(false);
      expect(result.issues.map(({ code }) => code)).toContain('FOCUS_LIMIT_EXCEEDED');
      expect(result).not.toHaveProperty('graph');
    });
    expect(wide.childRequests[0]?.limit).toBeLessThanOrEqual(3);
  });

  test('rejects invalid options without touching the data source', async () => {
    const source = new IndexedPedigreeSource(family);
    const results = await Promise.all(
      [
        { id: ' ', depth: 1 },
        { id: 'focus', depth: -1 },
        { id: 'focus', depth: 1.5 },
        { id: 'focus', depth: 33 },
        { id: 'focus', depth: 1, maxIndividuals: 0 },
        { id: 'focus', depth: 1, maxIndividuals: 10_001 },
      ].map((options) => Kinship.focus(source, options)),
    );
    results.forEach((result) => {
      expect(result.ok).toBe(false);
      expect(result.issues.map(({ code }) => code)).toContain('INVALID_INPUT');
    });
    expect(source.idRequests).toEqual([]);
    expect(source.childRequests).toEqual([]);
  });

  test('rejects leaked rows, duplicate identities, sparse batches, and malformed relationship fields', async () => {
    const invalid: readonly (readonly KinshipParrotInput[])[] = [
      [{ id: 'wrong-focus' }],
      [{ id: 'focus' }, { id: 'focus' }],
      Array<KinshipParrotInput>(2),
      [{ id: 'focus', fatherId: ' bad ' }],
    ];
    const roots = await Promise.all(
      invalid.map((rows) =>
        Kinship.focus(
          {
            getByIds: () => rows,
            getChildren: () => [],
          },
          { id: 'focus', depth: 1 },
        ),
      ),
    );
    const childRows = await Kinship.focus(
      {
        getByIds: () => [{ id: 'focus' }],
        getChildren: () => [{ id: 'private-other-bird', fatherId: 'other-parent' }],
      },
      { id: 'focus', depth: 1 },
    );
    expect(JSON.stringify(childRows)).not.toContain('private-other-bird');
    [...roots, childRows].forEach((result) => {
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.severity === 'error')).toBe(true);
      expect(result).not.toHaveProperty('graph');
    });
  });

  test('rejects provider failures and aborts without returning a partial result', async () => {
    const outage = new Error('data source unavailable');
    const abort = new AbortController();
    const reason = new Error('stop reading');
    abort.abort(reason);
    const untouched = new IndexedPedigreeSource(family);
    await expect(Kinship.focus(untouched, { id: 'focus', depth: 1, signal: abort.signal })).rejects.toThrow(
      'stop reading',
    );
    expect(untouched.idRequests).toEqual([]);
    await expect(
      Kinship.focus(
        {
          getByIds: () => [{ id: 'focus' }],
          getChildren: async () => {
            throw outage;
          },
        },
        { id: 'focus', depth: 1 },
      ),
    ).rejects.toThrow('data source unavailable');

    const active = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    await expect(
      Kinship.focus(
        {
          getByIds: (_ids, signal) => {
            signals.push(signal);
            active.abort(reason);
            return [{ id: 'focus' }];
          },
          getChildren: () => {
            throw new Error('unexpected operation after cancellation');
          },
        },
        { id: 'focus', depth: 1, signal: active.signal },
      ),
    ).rejects.toThrow('stop reading');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toBe(reason);
  });

  test('rejects conflicting versions of the same individual instead of merging different reads', async () => {
    const first = { id: 'child-a', fatherId: 'focus' };
    const shared = { id: 'child-b', fatherId: 'focus', motherId: 'child-a' };
    const result = await Kinship.focus(
      {
        getByIds: () => [{ id: 'focus' }],
        getChildren: (ids) =>
          ids.includes('focus') ? [first, { ...shared, gender: 'female' }] : [{ ...shared, gender: 'male' }],
      },
      { id: 'focus', depth: 2 },
    );
    expect(result.ok).toBe(false);
    expect(result.issues.map(({ code }) => code)).toContain('INVALID_FOCUS_SOURCE');
    expect(result).not.toHaveProperty('graph');
  });

  test('detects when direct lookup proves that a completed child lookup omitted a matching row', async () => {
    const birds = [
      { id: 'focus', fatherId: 'A' },
      { id: 'A', fatherId: 'focus' },
    ];
    const result = await Kinship.focus(
      {
        getByIds: (ids) => birds.filter((bird) => ids.includes(bird.id)),
        getChildren: () => [],
      },
      { id: 'focus', depth: 1 },
    );
    expect(result.ok).toBe(false);
    expect(result.issues.map(({ code }) => code)).toContain('INVALID_FOCUS_SOURCE');
    expect(result).not.toHaveProperty('graph');
  });

  test('does not accept a provider batch larger than the requested limit as a complete graph', async () => {
    const result = await Kinship.focus(
      {
        getByIds: () => [{ id: 'focus' }],
        getChildren: (_ids, limit) =>
          Array.from({ length: limit + 1 }, (_, i) => ({ id: String(i), fatherId: 'focus' })),
      },
      { id: 'focus', depth: 1, maxIndividuals: 5 },
    );
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('graph');
  });

  test('isolates overlapping reads and cancellation on a shared provider', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const controller = new AbortController();
    const source = {
      async getByIds(ids: readonly string[]) {
        if (ids.includes('slow')) {
          entered();
          await gate;
        }
        return ids.map((id) => ({ id }));
      },
      getChildren: () => [],
    };
    const slow = Kinship.focus(source, { id: 'slow', depth: 0, maxIndividuals: 1, signal: controller.signal });
    await started;
    try {
      const other = await Kinship.focus(source, { id: 'other', depth: 0, maxIndividuals: 1 });
      if (!other.ok) throw new Error('Expected the concurrent read to succeed.');
      expect(other.scope.id).toBe('other');
      expect(other.graph.nodes).toMatchObject([{ kind: 'individual', individualId: 'other' }]);
    } finally {
      controller.abort(new Error('cancel slow read'));
      release();
    }
    await expect(slow).rejects.toThrow('cancel slow read');
  });
});
