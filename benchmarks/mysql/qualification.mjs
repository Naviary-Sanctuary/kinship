import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createHistogram, performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { getHeapSpaceStatistics } from 'node:v8';
import mysql from 'mysql2/promise';

const moduleEntry = process.env.KINSHIP_PACKAGE_ENTRY;
const { Kinship } = await import(
  moduleEntry
    ? moduleEntry.startsWith('file:')
      ? moduleEntry
      : pathToFileURL(resolve(moduleEntry)).href
    : new URL('../../dist/index.js', import.meta.url).href
);
const args = new Map();
process.argv.slice(2).forEach((argument) => {
  const match = /^--(seconds|rate|readers)=(\d+)$/.exec(argument);
  assert.ok(match && !args.has(match[1]), 'Use --seconds=N --rate=N --readers=N');
  args.set(match[1], Number(match[2]));
});
const seconds = args.get('seconds') ?? 7200;
const rate = args.get('rate') ?? 20;
const readers = args.get('readers') ?? 8;
assert.ok(seconds >= 10 && seconds <= 86400 && rate >= 1 && rate <= 200 && readers >= 1 && readers <= 64);
assert.equal(typeof global.gc, 'function', 'Run Node with --expose-gc');
const url = new URL(process.env.KINSHIP_MYSQL_URL);
assert.equal(url.protocol, 'mysql:');
assert.equal(url.pathname, '/kinship_qualification', 'Use a dedicated kinship_qualification schema');
const pool = mysql.createPool({
  host: url.hostname,
  port: Number(url.port || 3306),
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database: 'kinship_qualification',
  connectionLimit: readers + 1,
  connectTimeout: 5000,
  charset: 'UTF8MB4_BIN',
});
const table = 'kinship_q_' + randomUUID().replaceAll('-', '');
const childLookupSql = `(SELECT id, fatherId, motherId FROM ${table} FORCE INDEX (by_father) WHERE fatherId IN (?) LIMIT ?)
       UNION ALL
       (SELECT id, fatherId, motherId FROM ${table} FORCE INDEX (by_mother)
         WHERE motherId IN (?) AND (fatherId IS NULL OR fatherId NOT IN (?)) LIMIT ?)
       LIMIT ?`;
const idLookupSql = `SELECT id, fatherId, motherId FROM ${table} WHERE id IN (?)`;
const gates = { p95Ms: 100, p99Ms: 250, unexpectedFailures: 0, dropped: 0, peakRssMiB: 512, retainedGrowthMiB: 32 };
const shapes = ['small', 'medium', 'wide', 'byte-limit'];
const loadSequence = [
  'small',
  'medium',
  'small',
  'wide',
  'small',
  'medium',
  'small',
  'byte-limit',
  'small',
  'medium',
  'small',
  'wide',
  'small',
  'medium',
  'small',
  'medium',
  'small',
  'wide',
  'small',
  'medium',
];
const sizes = { small: 2, medium: 40, wide: 350, 'byte-limit': 1800 };
const families = { small: [], medium: [], wide: [], 'byte-limit': [] };
const plan = {};
const sourceQueries = { ids: 0, children: 0, rows: 0, largestBatch: 0 };
const totals = Object.fromEntries(
  shapes.map((key) => [
    key,
    {
      count: 0,
      dispatched: 0,
      bytesMax: 0,
      maxSourceRows: 0,
      active: 0,
      peakLeased: 0,
      histogram: createHistogram(),
    },
  ]),
);
const aggregate = createHistogram();
const window = createHistogram();
const samples = [];
let created = false,
  stopped = false,
  fatal,
  interval,
  writing;
let completed = 0,
  scheduled = 0,
  dropped = 0,
  lateArrivals = 0,
  writerCommits = 0,
  expectedLimits = 0,
  activePeak = 0,
  leasedReaders = 0,
  peakLeasedReaders = 0;
let start,
  writerConnection,
  lastReportedWrites = 0,
  lastWindowAt;
const stop = () => {
  stopped = true;
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

class MysqlPedigreeSource {
  constructor(connection) {
    this.connection = connection;
    this.destroyed = false;
    this.rowsRead = 0;
    this.calls = 0;
  }

  async read(sql, values, signal) {
    signal?.throwIfAborted();
    const abort = () => {
      this.destroyed = true;
      this.connection.destroy();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const [rows] = await this.connection.query({ sql, timeout: 5000 }, values);
      this.rowsRead += rows.length;
      this.calls++;
      sourceQueries.rows += rows.length;
      sourceQueries.largestBatch = Math.max(sourceQueries.largestBatch, rows.length);
      return rows;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  getByIds(ids, signal) {
    sourceQueries.ids++;
    return this.read(idLookupSql, [ids], signal);
  }

  getChildren(ids, limit, signal) {
    sourceQueries.children++;
    // The two ordered roles are disjoint after excluding rows found by the first branch.
    // Apply LIMIT inside each indexed lookup as well as to the combined result.
    return this.read(childLookupSql, [ids, limit, ids, ids, limit, limit], signal);
  }
}

class Qualification {
  async read(ordinal, due) {
    const shape = loadSequence[ordinal % loadSequence.length];
    const group = families[shape];
    const counters = totals[shape];
    const index = counters.dispatched++;
    const family = group[index % group.length];
    const acquiredAt = performance.now();
    const connection = await pool.getConnection();
    const source = new MysqlPedigreeSource(connection);
    counters.peakLeased = Math.max(counters.peakLeased, ++counters.active);
    peakLeasedReaders = Math.max(peakLeasedReaders, ++leasedReaders);
    let committed = false;
    try {
      await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
      const result = await Kinship.focus(source, { id: family.target, depth: 1 });
      await connection.commit();
      committed = true;
      const json = JSON.stringify(result);
      const end = performance.now();
      assert.ok(Buffer.byteLength(json) <= 2 ** 20, 'Focus result exceeded the default byte budget');
      const micros = Math.max(1, Math.ceil((end - due) * 1000));
      if (shape === 'byte-limit') {
        assert.equal(result.ok, false, 'Oversized family must reject default byte budget');
        assert.equal(result.issues[0].code, 'FOCUS_RESULT_TOO_LARGE');
        assert.equal(result.graph, undefined);
        expectedLimits++;
      } else {
        assert.equal(result.ok, true, 'Expected complete focused graph');
        const hash = createHash('sha256').update(json).digest('hex');
        const version = family.expected.indexOf(hash);
        assert.ok(version >= 0, 'Wrong family, clipped data or mixed database snapshot');
        family.seen |= 1 << version;
      }
      assert.ok(source.calls <= 3 && source.rowsRead <= sizes[shape] + 6, 'Non-local provider work');
      counters.maxSourceRows = Math.max(counters.maxSourceRows, source.rowsRead);
      counters.count++;
      counters.bytesMax = Math.max(counters.bytesMax, Buffer.byteLength(json));
      counters.histogram.record(micros);
      aggregate.record(micros);
      window.record(micros);
      completed++;
      if (acquiredAt - due > 1000 / rate) lateArrivals++;
    } finally {
      try {
        if (!committed && !source.destroyed) await connection.rollback();
      } finally {
        counters.active--;
        leasedReaders--;
        if (!source.destroyed) connection.release();
      }
    }
  }

  sample() {
    const now = performance.now();
    global.gc();
    const memory = process.memoryUsage();
    const sample = {
      seconds: Math.round((now - start) / 1000),
      secondsInWindow: Math.round((now - lastWindowAt) / 1000),
      requests: window.count,
      writerCommits: writerCommits - lastReportedWrites,
      p95Ms: window.count ? window.percentile(95) / 1000 : null,
      p99Ms: window.count ? window.percentile(99) / 1000 : null,
      maxMs: window.count ? window.max / 1000 : null,
      heapMiB: memory.heapUsed / 2 ** 20,
      oldSpaceMiB:
        getHeapSpaceStatistics()
          .filter((s) => s.space_name === 'old_space' || s.space_name === 'large_object_space')
          .reduce((total, s) => total + s.space_used_size, 0) /
        2 ** 20,
      rssMiB: memory.rss / 2 ** 20,
    };
    samples.push(sample);
    process.stderr.write(JSON.stringify(sample) + '\n');
    if (sample.secondsInWindow >= 30) {
      assert.ok(
        sample.requests > 0 && sample.p95Ms <= gates.p95Ms && sample.p99Ms <= gates.p99Ms,
        'Per-window latency gate failed: ' + JSON.stringify(sample),
      );
      assert.ok(sample.writerCommits >= sample.secondsInWindow * 0.75, 'Writer did not keep pace');
    }
    assert.ok(process.resourceUsage().maxRSS / 1024 <= gates.peakRssMiB, 'Reader process RSS exceeded budget');
    lastReportedWrites = writerCommits;
    lastWindowAt = now;
    window.reset();
  }
}

const run = new Qualification();
try {
  const [[{ version }]] = await pool.query('SELECT VERSION() AS version');
  assert.match(version, /^8\.4\./, 'Qualification targets MySQL 8.4 LTS');
  await pool.query(`CREATE TABLE ${table} (id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    fatherId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin,
    motherId VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin,
    KEY by_father(fatherId), KEY by_mother(motherId)) ENGINE=InnoDB`);
  created = true;
  for (let offset = 0; offset < 100000; offset += 1000) {
    const founders = Array.from({ length: 1000 }, (_, i) => ['unrelated-' + (i + offset)]);
    await pool.query(`INSERT INTO ${table}(id) VALUES ?`, [founders]);
  }
  for (let index = 0; index < 24; index++) {
    const shape = index < 16 ? 'small' : index < 20 ? 'medium' : index < 22 ? 'wide' : 'byte-limit';
    const prefix = index.toString(16).padStart(8, '0') + '-aead-4000-8000-';
    const ids = Array.from({ length: sizes[shape] + 9 }, (_, i) => prefix + i.toString(16).padStart(12, '0'));
    const [target, father0, father1, mother, partner, other, child0, child1] = ids;
    const rows = [
      [target, father0, mother],
      [father0, null, null],
      [father1, null, null],
      [mother, null, null],
      [partner, null, null],
      [other, null, null],
      [child0, target, partner],
      [child1, other, partner],
      ...ids.slice(9).map((id) => [id, target, shape === 'byte-limit' ? null : partner]),
    ];
    await pool.query(`INSERT INTO ${table}(id,fatherId,motherId) VALUES ?`, [rows]);
    const expected =
      shape === 'byte-limit'
        ? []
        : [0, 1].map((state) => {
            const visible = [
              { id: target, fatherId: state ? father1 : father0, motherId: mother },
              { id: state ? father1 : father0 },
              { id: mother },
              { id: partner },
              ...[state ? child1 : child0, ...ids.slice(9)].map((id) => ({ id, fatherId: target, motherId: partner })),
            ];
            const graph = new Kinship(visible).build();
            assert.equal(graph.ok, true);
            return createHash('sha256')
              .update(JSON.stringify({ ...graph, scope: { id: target, depth: 1, boundaryParents: [] } }))
              .digest('hex');
          });
    families[shape].push({ target, father0, father1, other, child0, child1, state: 0, seen: 0, expected });
  }
  await pool.query(`ANALYZE TABLE ${table}`);
  const [[{ registryRows }]] = await pool.query(`SELECT COUNT(*) AS registryRows FROM ${table}`);
  const probeIds = [families.small[0].target];
  const [byIdPlan] = await pool.query('EXPLAIN ' + idLookupSql, [probeIds]);
  assert.equal(byIdPlan[0].key, 'PRIMARY');
  assert.notEqual(byIdPlan[0].type, 'ALL');
  plan.byId = { key: byIdPlan[0].key, access: byIdPlan[0].type };
  const [childrenPlan] = await pool.query('EXPLAIN ' + childLookupSql, [
    probeIds,
    2001,
    probeIds,
    probeIds,
    2001,
    2001,
  ]);
  const tableLookups = childrenPlan.filter((row) => row.table === table);
  assert.equal(tableLookups.length, 2);
  assert.deepEqual(tableLookups.map((row) => row.key).sort(), ['by_father', 'by_mother']);
  assert.ok(tableLookups.every((row) => row.type !== 'ALL'));
  plan.children = tableLookups.map((row) => ({ key: row.key, access: row.type }));

  writerConnection = await pool.getConnection();
  const warmReaders = await Promise.all(Array.from({ length: readers }, () => pool.getConnection()));
  warmReaders.forEach((conn) => conn.release());
  start = performance.now();
  const stopAt = start + seconds * 1000;
  lastWindowAt = start;
  if (seconds >= 60)
    interval = setInterval(() => {
      try {
        run.sample();
      } catch (error) {
        fatal ??= error;
        stopped = true;
      }
    }, 60000);
  writing = (async () => {
    let next = start;
    while (!stopped && performance.now() < stopAt) {
      const family = families.small[writerCommits % families.small.length];
      const state = family.state ^ 1;
      await writerConnection.query(
        {
          sql: `UPDATE ${table} SET fatherId = CASE id WHEN ? THEN ? WHEN ? THEN ? ELSE ? END
        WHERE id IN (?,?,?)`,
          timeout: 5000,
        },
        [
          family.target,
          state ? family.father1 : family.father0,
          family.child0,
          state ? family.other : family.target,
          state ? family.target : family.other,
          family.target,
          family.child0,
          family.child1,
        ],
      );
      family.state = state;
      writerCommits++;
      next += 500;
      await sleep(Math.max(0, next - performance.now()));
    }
  })().catch((error) => {
    fatal ??= error;
    stopped = true;
  });
  process.stderr.write(JSON.stringify({ phase: 'load', version, registryRows, seconds, rate, readers, gates }) + '\n');
  const pending = new Set();
  for (let i = 0; i < seconds * rate && !stopped; i++) {
    const due = start + (Math.floor(i / readers) * readers * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    if (stopped) break;
    scheduled++;
    if (pending.size >= readers) {
      dropped++;
      continue;
    }
    const task = run
      .read(i, due)
      .catch((error) => {
        fatal ??= error;
        stopped = true;
      })
      .finally(() => pending.delete(task));
    pending.add(task);
    activePeak = Math.max(activePeak, pending.size);
  }
  await Promise.all(pending);
  if (!stopped) await sleep(Math.max(0, stopAt - performance.now()));
  stopped = true;
  await writing;
  clearInterval(interval);
  if (fatal) throw fatal instanceof Error ? fatal : new Error('Qualification failed', { cause: fatal });
  if (window.count) run.sample();
  const elapsedMs = performance.now() - start;
  assert.equal(scheduled, seconds * rate, 'Premature end of offered load');
  assert.equal(dropped, gates.dropped, 'Insufficient concurrency capacity for the offered load');
  assert.equal(completed, scheduled, 'Some arrivals did not complete');
  assert.equal(activePeak, readers, 'Concurrent burst dispatch was not reached');
  assert.equal(peakLeasedReaders, readers, 'Concurrent MySQL reader connections were not exercised');
  assert.ok(
    writerCommits >= seconds * 0.75 && families.small.some((f) => f.seen === 3),
    'Snapshot mutations were not exercised',
  );
  assert.ok(
    aggregate.percentile(95) / 1000 <= gates.p95Ms && aggregate.percentile(99) / 1000 <= gates.p99Ms,
    'Overall latency gate failed',
  );
  const qualifies = seconds >= 7200 && rate >= 20 && readers >= 8;
  assert.ok(elapsedMs >= seconds * 1000 - 2, 'The measurement interval ended early');
  const summary = {};
  Object.entries(totals).forEach(([shape, s]) => {
    assert.ok(s.count > 0 && s.count === s.dispatched);
    assert.ok(s.histogram.percentile(99) / 1000 <= gates.p99Ms, 'P99 exceeded for ' + shape);
    summary[shape] = {
      count: s.count,
      peakLeasedReaders: s.peakLeased,
      maxSourceRows: s.maxSourceRows,
      maxBytes: s.bytesMax,
      p95Ms: s.histogram.percentile(95) / 1000,
      p99Ms: s.histogram.percentile(99) / 1000,
      maxMs: s.histogram.max / 1000,
    };
  });
  let retainedGrowthMiB = null;
  if (seconds >= 600) {
    assert.ok(samples.length >= Math.floor(seconds / 60) - 1, 'Missing memory samples');
    const baseline = samples.slice(1, 4);
    const ending = samples.slice(-3);
    retainedGrowthMiB = {};
    ['heapMiB', 'oldSpaceMiB', 'rssMiB'].forEach((metric) => {
      const warm = baseline.map((s) => s[metric]).sort((a, b) => a - b)[1];
      const end = ending.map((s) => s[metric]).sort((a, b) => a - b)[1];
      retainedGrowthMiB[metric] = +(end - warm).toFixed(2);
      if (metric !== 'rssMiB')
        assert.ok(end - warm <= gates.retainedGrowthMiB, 'Retained memory growth exceeded ' + metric);
    });
  }
  process.stdout.write(
    JSON.stringify({
      qualified: qualifies,
      profile: qualifies ? 'endurance' : 'smoke',
      version,
      node: process.version,
      seconds,
      elapsedMs,
      rate,
      readers,
      registryRows,
      plan,
      gates,
      scheduled,
      completed,
      dropped,
      lateArrivals,
      writerCommits,
      expectedLimits,
      correctnessFailures: 0,
      scope:
        'Dedicated MySQL 8.4, TCP, warm indexed reads, repeatable read; scheduled arrival through commit and JSON serialization',
      burstSize: readers,
      burstIntervalMs: (readers * 1000) / rate,
      peakLeasedReaders,
      peakInFlight: activePeak,
      peakRssMiB: process.resourceUsage().maxRSS / 1024,
      retainedGrowthMiB,
      queries: sourceQueries,
      completedPerSecond: completed / (elapsedMs / 1000),
      p95Ms: aggregate.percentile(95) / 1000,
      p99Ms: aggregate.percentile(99) / 1000,
      maxMs: aggregate.max / 1000,
      shapes: summary,
      samples,
    }) + '\n',
  );
} finally {
  stopped = true;
  clearInterval(interval);
  await writing;
  writerConnection?.release();
  try {
    if (created) await pool.query(`DROP TABLE ${table}`);
  } finally {
    await pool.end();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
