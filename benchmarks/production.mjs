import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Kinship } from '../dist/index.js';

const workloads = ['focus-10k', 'focus-1m', 'fanout-limit', 'deep', 'wide', 'cycle', 'concurrent-focus'];
const scenario = process.argv[2];
const samples = 21;
const heapLimitMiB = 512;

if (!scenario) {
  // Isolate each scenario so its high-water RSS does not include the previous one.
  const results = workloads.map((workload) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['--expose-gc', `--max-old-space-size=${heapLimitMiB}`, fileURLToPath(import.meta.url), workload],
        { encoding: 'utf8' },
      ),
    ),
  );
  assert.deepEqual(results[0].provider, results[1].provider);
  assert.equal(results[0].resultSha256, results[1].resultSha256);

  process.stdout.write(
    JSON.stringify(
      {
        node: process.version,
        platform: `${os.platform()} ${os.release()} ${os.arch()}`,
        cpu: os.cpus()[0]?.model,
        samples,
        warmupRuns: 1,
        heapLimitMiB,
        timing:
          'Warm, in-memory, one Node process per workload. Only concurrent-focus overlaps requests. Excludes fixture setup, explicit pre-run GC, assertions and serialization.',
        memory:
          'Process peak RSS in MiB, including runtime, fixture, indexes and all runs. The heap limit caps V8 old space.',
        results,
      },
      null,
      2,
    ) + '\n',
  );
} else if (scenario === 'concurrent-focus') {
  assert.ok(global.gc, 'Workers require Node with --expose-gc');
  const concurrency = 32;
  const ids = Array.from({ length: concurrency }, (_, index) => `focus-${index}`);
  // All families share an ancestor; the other families' descendants must stay outside each result.
  const birds = [
    { id: 'shared' },
    ...ids.flatMap((id) => [
      { id, fatherId: `parent-${id}` },
      { id: `parent-${id}`, fatherId: 'shared' },
      { id: `child-${id}`, fatherId: id },
    ]),
  ];
  const byId = new Map(birds.map((bird) => [bird.id, bird]));
  const byParent = new Map();
  birds.forEach((bird) => {
    if (!bird.fatherId) return;
    if (!byParent.has(bird.fatherId)) byParent.set(bird.fatherId, []);
    byParent.get(bird.fatherId).push(bird);
  });
  const source = {
    async getByIds(batch) {
      await yieldToEventLoop();
      return batch.map((id) => byId.get(id)).filter(Boolean);
    },
    async getChildren(parents, limit) {
      await yieldToEventLoop();
      return parents.flatMap((id) => byParent.get(id) ?? []).slice(0, limit);
    },
  };
  global.gc();
  const fixtureRssMiB = Math.round(process.memoryUsage.rss() / 2 ** 20);
  const requestTimes = [];
  let timedBatchMs = 0;
  let active = 0;
  let maxInFlight = 0;
  for (let round = 0; round <= samples; round++) {
    global.gc();
    const batchStart = performance.now();
    const completed = await Promise.all(
      ids.map(async (id) => {
        active++;
        maxInFlight = Math.max(maxInFlight, active);
        const start = performance.now();
        const result = await Kinship.focus(source, { id, depth: 2 });
        const elapsedMs = performance.now() - start;
        active--;
        return { id, result, elapsedMs };
      }),
    );
    if (round > 0) timedBatchMs += performance.now() - batchStart;
    assert.equal(active, 0);
    completed.forEach(({ id, result, elapsedMs }) => {
      assert.equal(result.ok, true);
      assert.equal(result.scope.id, id);
      assert.equal(result.issues.length, 0);
      assert.deepEqual(
        result.graph.nodes
          .filter((node) => node.kind === 'individual')
          .map((node) => node.individualId)
          .sort(),
        [id, `parent-${id}`, `child-${id}`, 'shared'].sort(),
      );
      if (round > 0) requestTimes.push(elapsedMs);
    });
  }
  assert.equal(maxInFlight, concurrency);
  requestTimes.sort((a, b) => a - b);
  process.stdout.write(
    JSON.stringify({
      scenario,
      population: birds.length,
      maxInFlight,
      measuredRequests: requestTimes.length,
      medianMs: +requestTimes[Math.ceil(requestTimes.length * 0.5) - 1].toFixed(3),
      p95Ms: +requestTimes[Math.ceil(requestTimes.length * 0.95) - 1].toFixed(3),
      requestsPerSecond: Math.round((requestTimes.length * 1000) / timedBatchMs),
      fixtureRssMiB,
      peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      source:
        'One event loop, indexed memory, setImmediate per read. Throughput uses total wall time of measured batches.',
    }) + '\n',
  );
} else {
  assert.ok(workloads.includes(scenario), 'Unknown benchmark workload');
  assert.ok(global.gc, 'Workers require Node with --expose-gc');
  const exceedsBudget = scenario === 'fanout-limit';
  const focused = scenario.startsWith('focus-') || exceedsBudget;
  const population = {
    'focus-10k': 10_000,
    'focus-1m': 1_000_000,
    'fanout-limit': 130_001,
    deep: 40_000,
    wide: 130_002,
    cycle: 5_000,
  }[scenario];
  let records;
  let source;
  let provider;
  if (focused) {
    const family = exceedsBudget
      ? [
          { id: 'focus' },
          ...Array.from({ length: population - 1 }, (_, index) => ({ id: `child-${index}`, fatherId: 'focus' })),
        ]
      : [
          { id: 'focus', fatherId: 'father', motherId: 'mother' },
          { id: 'father', fatherId: 'grandfather' },
          { id: 'mother' },
          { id: 'grandfather', fatherId: 'great-grandfather' },
          { id: 'great-grandfather', fatherId: 'outside-ancestor' },
          { id: 'outside-ancestor' },
          { id: 'child', fatherId: 'focus' },
          { id: 'grandchild', fatherId: 'child' },
          { id: 'great-grandchild', fatherId: 'grandchild' },
          { id: 'outside-descendant', fatherId: 'great-grandchild' },
          { id: 'sibling', fatherId: 'father', motherId: 'mother' },
        ];
    const byId = new Map(family.map((bird) => [bird.id, bird]));
    // Unrelated founders have no entries in the parent-to-children index.
    for (let index = family.length; index < population; index++) {
      const id = `other-${index}`;
      byId.set(id, { id });
    }
    const children = new Map();
    family.forEach((bird) => {
      [bird.fatherId, bird.motherId].filter(Boolean).forEach((parent) => {
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(bird);
      });
    });
    assert.equal(byId.size, population);
    source = {
      getByIds(ids) {
        provider.calls++;
        provider.indexLookups += ids.length;
        const rows = ids.map((id) => byId.get(id)).filter(Boolean);
        provider.rowsRead += rows.length;
        return rows;
      },
      getChildren(parentIds, limit) {
        provider.calls++;
        const rows = new Set();
        parentIds.some((parentId) => {
          provider.indexLookups++;
          const matches = children.get(parentId) ?? [];
          matches.some((bird) => {
            provider.rowsRead++;
            rows.add(bird);
            return rows.size === limit;
          });
          return rows.size === limit;
        });
        return [...rows];
      },
    };
  } else if (scenario === 'deep') {
    records = Array.from({ length: population }, (_, index) => ({
      id: `bird-${index}`,
      ...(index > 0 && { fatherId: `bird-${index - 1}` }),
    }));
  } else if (scenario === 'wide') {
    records = [
      { id: 'father' },
      { id: 'mother' },
      ...Array.from({ length: population - 2 }, (_, index) => ({
        id: `child-${index}`,
        fatherId: 'father',
        motherId: 'mother',
      })),
    ];
  } else {
    // Interconnected cycles have a linear-size diagnostic despite many possible witnesses.
    records = Array.from({ length: population }, (_, index) => ({
      id: String(index),
      ...(index + 1 < population && { fatherId: String(index + 1) }),
      ...(index > 0 && { motherId: '0' }),
    }));
  }

  global.gc();
  const fixtureRssMiB = Math.round(process.memoryUsage.rss() / 2 ** 20);
  const timings = [];
  let nodes = 0;
  let edges = 0;
  let resultSha256;
  let bytes;
  for (let run = 0; run <= samples; run++) {
    global.gc();
    provider = { calls: 0, indexLookups: 0, rowsRead: 0 };
    const start = performance.now();
    const result = focused ? await Kinship.focus(source, { id: 'focus', depth: 3 }) : new Kinship(records).build();
    const elapsedMs = performance.now() - start;
    if (run > 0) timings.push(elapsedMs);

    if (exceedsBudget) {
      assert.equal(result.ok, false);
      assert.equal(result.issues[0].code, 'FOCUS_LIMIT_EXCEEDED');
      assert.equal(result.graph, undefined);
      assert.equal(provider.calls, 2);
      assert.equal(provider.indexLookups, 2);
      assert.ok(provider.rowsRead > 1 && provider.rowsRead <= 2001);
    } else if (scenario === 'cycle') {
      assert.equal(result.ok, false);
      assert.equal(result.issues.length, 1);
      assert.equal(result.issues[0].code, 'PARENTAGE_CYCLE');
      assert.equal(result.issues[0].relatedIds.length, population);
    } else {
      assert.equal(result.ok, true);
      assert.equal(result.issues.length, 0);
      assert.equal(result.graph.components.length, 1);
      nodes = result.graph.nodes.length;
      edges = result.graph.edges.length;
      if (focused) {
        assert.equal(nodes, 14);
        assert.equal(edges, 13);
        assert.ok(provider.calls <= 8 && provider.indexLookups <= 12 && provider.rowsRead <= 12);
        const serialized = JSON.stringify(result);
        bytes = Buffer.byteLength(serialized);
        const hash = createHash('sha256').update(serialized).digest('hex');
        if (run > 0) assert.equal(hash, resultSha256);
        resultSha256 = hash;
      } else {
        assert.equal(nodes, scenario === 'deep' ? population * 2 - 1 : population + 1);
        assert.equal(edges, scenario === 'deep' ? (population - 1) * 2 : population);
        assert.equal(result.graph.components[0].maxLineageDepth, scenario === 'deep' ? population - 1 : 1);
      }
    }
  }
  timings.sort((left, right) => left - right);
  process.stdout.write(
    JSON.stringify({
      scenario,
      population,
      nodes,
      edges,
      medianMs: +timings[Math.ceil(samples * 0.5) - 1].toFixed(3),
      p95Ms: +timings[Math.ceil(samples * 0.95) - 1].toFixed(3),
      fixtureRssMiB,
      peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      ...(focused && { provider, bytes, resultSha256 }),
    }) + '\n',
  );
}
