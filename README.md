# kinship

Deterministic, renderer-neutral pedigree topology engine for Naviary.

`kinship` accepts the structural fields already present on backend `Parrot`
entities and optional `Pair` entities. It returns a deterministic,
JSON-serializable graph that can be sent to the frontend without converting
`Map` objects or reconstructing couples and sibling groups.

This package projects supplied parentage into graph topology. It does not verify
DNA parentage, calculate kinship or inbreeding coefficients, or provide
clinical, genetic, or breeding decisions. See
[`INTEROPERABILITY.md`](./INTEROPERABILITY.md) before integrating standards or
scientific workflows.

## Why a family node exists

The reference pedigrees connect children from the center of a couple, not from
two unrelated parent-to-child lines. `kinship` represents that semantic
junction as a first-class `family` node:

```text
individual ──▶ family ◀── individual
                  │
                  ├──▶ child
                  └──▶ child
```

A graph renderer can hide the family node and draw the familiar horizontal
couple line. Coordinates, card sizes, colors, spacing, and edge routing remain
renderer responsibilities.

## Install

The published stable version is `0.2.1`. Install it with either package manager for bulk graph construction.

```sh
bun add @naviary-sanctuary/kinship@^0.2.1
```

```sh
npm install @naviary-sanctuary/kinship@^0.2.1
```

This branch contains the **1.0.0-rc.2** release candidate. To try the new
`Kinship.focus()` API, run `bun install --frozen-lockfile` and `npm pack` in
this checkout, then install the resulting
`naviary-sanctuary-kinship-1.0.0-rc.2.tgz` in the consuming project.

Run the package on Node.js 20 or newer or Bun 1.2 or newer. The published
package is ESM-only; use `import` rather than `require()`.

## Quick start

Save this as `pedigree.mjs` and run `node pedigree.mjs` or `bun pedigree.mjs`.

```js
import { Kinship } from '@naviary-sanctuary/kinship';

const result = new Kinship([{ id: 'rio' }, { id: 'luna' }, { id: 'pip', fatherId: 'rio', motherId: 'luna' }]).build();

if (result.ok) {
  console.log(result.graph.nodes.length, result.graph.edges.length); // 4 3
}
result.issues.forEach((issue) => console.error(issue.severity, issue.code, issue.message));
```

The graph contains three birds and one family junction. If you omit Luna's
record but keep Pip's `motherId`, the graph still includes Luna and reports an
`UNRESOLVED_INDIVIDUAL` warning. If you set Pip's `fatherId` to `'pip'`,
`ok` becomes `false` and the `SELF_PARENT` issue identifies the field to correct.

## Open one individual's pedigree (1.0 candidate)

Use `Kinship.focus(source, { id, depth })` to request one individual's direct
ancestors and descendants. Kinship reads one generation at a time through your
source. A depth of zero reads only the selected ID. Neither a whole-registry
list nor a prebuilt graph is required.

```js
import { Kinship } from '@naviary-sanctuary/kinship';

// A tiny indexed fixture. In an application these lookups run in your data store.
const birds = new Map([
  ['rio', { id: 'rio', fatherId: 'sol' }],
  ['sol', { id: 'sol', fatherId: 'luz' }],
]);
const children = new Map([['sol', [birds.get('rio')]]]);
const source = {
  getByIds: (ids) => ids.flatMap((id) => birds.get(id) ?? []),
  getChildren: (ids, limit) => [...new Set(ids.flatMap((id) => children.get(id) ?? []))].slice(0, limit),
};

const result = await Kinship.focus(source, { id: 'rio', depth: 1 });
if (result.ok) {
  // Rio and Sol are in the graph. The reference to Luz is beyond this depth.
  console.log(result.scope.boundaryParents); // [{ individualId: 'sol', field: 'fatherId', parentId: 'luz' }]
}
```

**Source contract.** Implement `getByIds(ids, signal?)` as an indexed ID lookup
and `getChildren(parentIds, limit, signal?)` as a lookup on both biological
parent columns. Return distinct matching children up to the supplied limit.
Apply the limit **inside the storage query** before fetching or materializing
rows. A smaller internal page size must not truncate the result. Both calls may
return arrays or promises. Use the same consistent read snapshot and authorization
scope for the whole operation. Only expose parent IDs the caller is authorized
to see, including references at the boundary. A running parameterized SQLite
example is in [the indexed storage integration test](./tests/sqlite-focus.mjs).

**Result contract.** The graph contains direct relatives and any additional
co-parent needed to keep a child's family junction intact. The search does not
expand the co-parent's family or infer descendants from Pair history. Use
`build()` when explicit Pair records, including childless partnerships, belong
in the graph. A recorded parent link intentionally clipped from a family appears
in `scope.boundaryParents`. An in-range lookup that returns no record produces
an unresolved node and an `UNRESOLVED_INDIVIDUAL` warning. Generation depths
and roots are relative to this graph. The depth limit also stops child queries,
so the result makes no claim about additional children beyond the last generation.

**Limits and failures.** Supply a depth from 0 through 32. The default budget is
2,000 represented individuals, including unresolved individuals and supporting
co-parents. Set `maxIndividuals` from 1 through 10,000 for your workload.
Focused IDs and parent references must fit in 256 UTF-8 bytes. A missing
focus returns `FOCUS_NOT_FOUND`. Crossing the individual budget returns
`FOCUS_LIMIT_EXCEEDED` with no partial graph. A source that contradicts an
earlier read or violates the requested scope can return `INVALID_FOCUS_SOURCE`.
The default `maxResultBytes` is 1,048,576 uncompressed UTF-8 bytes of compact
JSON, including graph, scope and diagnostics. Set it between 1,024 and
8,388,608 bytes. An oversized result yields `FOCUS_RESULT_TOO_LARGE` without
a partial graph. Narrow the depth or explicitly choose a larger budget.

`timeoutMs` limits the whole call, including reads, projection and result
size checks. The default is 5,000 ms; valid values are 1 through 60,000.
A deadline rejects with a `TimeoutError`. Caller cancellation retains the
caller's abort reason. The engine stops awaiting an unresponsive source and
passes the source a signal that covers both deadline and caller cancellation.
Forward it to the driver to release database resources. Synchronous JavaScript
can finish its current turn before the error is delivered. Handle domain
validation via `result.ok` and rejected promises for these operational errors.

## Using backend entities

Existing backend entities can be passed directly because the input contract is
structural:

```ts
import { Kinship } from '@naviary-sanctuary/kinship';

const result = new Kinship({
  parrots,
  pairs,
}).build();

if (!result.ok) {
  // Translate this structured result to the service's validation error contract.
  return { data: null, issues: result.issues };
}

return {
  data: {
    graph: result.graph,
    individuals: parrots.map(({ id, name, morph, gender, primaryPhotoId }) => ({
      id,
      name,
      morph,
      gender,
      primaryPhotoId,
    })),
    pairs: pairs.map(({ id, maleId, femaleId, pairedAt }) => ({
      id,
      maleId,
      femaleId,
      pairedAt,
    })),
  },
  issues: result.issues,
};
```

“Passed directly” means that no adapter DTO is required for these fields. Every
build still validates the complete cross-record pedigree invariants described
below, so a server entity that can exist in storage is not automatically a
valid Kinship input.

Only topology fields are returned. ORM entities are never copied into the
graph, so private events, audit fields, notes, files, and other internal data
cannot leak through this package. The API layer joins an explicit public DTO by
`individualId` and `pairIds`, as shown above.

## Input contract

```ts
interface KinshipParrotInput {
  id: string;
  fatherId?: string | null;
  motherId?: string | null;
  gender?: 'male' | 'female' | 'unknown';
}

interface KinshipPairInput {
  id: string;
  maleId: string;
  femaleId: string;
}
```

Additional fields such as name, morph, photos, hatch date, status, or pairing
date may exist on the input entity, but the engine deliberately ignores them.

`gender` keeps the existing Naviary field name. Here it is only the recorded
male/female/unknown reproductive-sex marker used to validate father/mother and
Pair roles. It is not a general gender-identity, karyotype, or taxonomy field.

### Source-of-truth rules

- `fatherId` and `motherId` are the only sources of biological parentage.
- Optional `Pair` records add partner relationships and preserve Pair history.
- Pair selection and lifecycle policy belong to the caller. The engine cannot
  infer soft deletion or historical status from ignored fields, so pass exactly
  the active-only or history-inclusive records intended for this graph.
- A Pair never creates a parent-child relationship.
- `Parrot.pairId` is intentionally ignored. It describes a current backlink,
  can become stale after breakup, and is not the Pair that produced that
  Parrot.
- Several Pair records with the same endpoints are retained on one visual
  family through their IDs.
- A Pair matching an inferred father/mother combination upgrades the family
  origin from `parentage` to `both`.

## Output contract

Successful builds return:

```ts
interface KinshipGraph {
  readonly schemaVersion: 1;
  readonly nodes: readonly (KinshipIndividualNode | KinshipFamilyNode)[];
  readonly edges: readonly (KinshipPartnerEdge | KinshipChildEdge)[];
  readonly components: readonly KinshipComponent[];
}
```

### Individual nodes

- Have one canonical node per individual ID.
- Use `resolution: 'resolved'` when a Parrot was supplied.
- Use `resolution: 'unresolved'` when another record references an ID absent
  from the input.
- Include normalized gender and `lineageDepth`, defined as the longest known
  biological-parent path from a founder. It is not a renderer rank.

### Family nodes

- Group siblings that have the same two known parents.
- Keep one-known-parent children in separate families so the engine does not
  invent a shared unknown parent.
- Represent childless explicit Pairs.
- Include Pair IDs, origin, missing parent roles, and `lineageDepth`, defined as
  the highest individual lineage depth among the known partners. It is not a
  renderer rank or coordinate.

Partner and child relationships live only in typed edges. `partner` edges carry
the male/female role; `child` edges connect the family junction to each child.
This is the canonical relationship source, so node metadata cannot drift from
duplicated relationship arrays.

### Components

Disconnected pedigrees are returned as separate components instead of being
attached to an artificial super-root. Each component includes its member node
IDs, biological root node IDs, and lineage-depth range.

### IDs

Node and edge IDs are deterministic, collision-safe strings. Treat them as
opaque values; their current encoding is not a public parsing contract. They
are graph-local identifiers, not durable registry IDs. Persist and join the
source `individualId` and `pairIds` instead.

## Validation policy

The engine returns `{ ok: false, issues }` and no misleading partial graph for:

- malformed or whitespace-padded IDs;
- sparse Parrot or Pair collections;
- invalid runtime `gender` enum values;
- duplicate Parrot or Pair IDs;
- self-parent and self-pair relationships;
- the same individual used as both parents;
- conflicting father/mother roles anywhere in the input;
- contradictory male/female roles anywhere in Pair history;
- Pair roles that contradict authoritative parentage in another family;
- biological parentage cycles.

The following conditions preserve the graph and return warnings:

- referenced Parrot data is absent;
- recorded gender conflicts with a father/mother role;
- Pair endpoints conflict with recorded gender;
- Pair male/female roles are reversed relative to authoritative parentage.

Unknown parent references become reference nodes instead of being discarded.
Cycle detection is always enabled because lineage depth cannot be truthfully
calculated for a cyclic pedigree. Each cyclic strongly connected component
returns one deterministic witness path, preventing overlapping cycles from
creating quadratic diagnostics.

### Issue codes

| Code                               | Severity         | Meaning                                                |
| ---------------------------------- | ---------------- | ------------------------------------------------------ |
| `INVALID_INPUT`                    | error            | Top-level shape or collection type is invalid.         |
| `INVALID_PARROT`                   | error            | A Parrot entry is missing or is not an object.         |
| `INVALID_INDIVIDUAL_ID`            | error            | A Parrot ID is missing, empty, or padded.              |
| `INVALID_GENDER`                   | error            | A supplied gender enum is unsupported.                 |
| `DUPLICATE_INDIVIDUAL_ID`          | error            | More than one Parrot uses an ID.                       |
| `INVALID_PARENT_ID`                | error            | A parent ID is empty, non-string, or padded.           |
| `SELF_PARENT` / `SAME_PARENT`      | error            | Parentage is self-referential or ambiguous.            |
| `PARENT_ROLE_CONFLICT`             | error            | An individual is declared in both parent roles.        |
| `PARENTAGE_CYCLE`                  | error            | A biological-parent cycle exists.                      |
| `INVALID_PAIR` / `INVALID_PAIR_ID` | error            | A Pair entry is missing, or it or its ID is invalid.   |
| `DUPLICATE_PAIR_ID`                | error            | More than one Pair uses an ID.                         |
| `INVALID_PAIR_ENDPOINT_ID`         | error            | A Pair endpoint ID is invalid.                         |
| `SELF_PAIR`                        | error            | A Pair connects an individual to itself.               |
| `PAIR_ROLE_CONFLICT`               | warning or error | Pair roles contradict parentage or other Pair records. |
| `UNRESOLVED_INDIVIDUAL`            | warning          | A referenced individual was not supplied.              |
| `PARENT_GENDER_CONFLICT`           | warning          | Recorded gender contradicts a parent role.             |
| `PAIR_GENDER_CONFLICT`             | warning          | Recorded gender contradicts a Pair role.               |

Issue arrays are deterministic for a given input. `inputIndex` refers to the
caller's original array, so reordering invalid input intentionally changes that
location metadata.

Once the input records pass structural validation, one build reports both role
conflicts and biological cycles. Use `individualId` or `pairId` to find the
record. When one role field conflicts, `field` identifies it. For a cycle,
`path` follows the parent links back to the starting individual.

## Production boundary

`build()` is synchronous and in-memory. Normal UUID-sized records scale close
to linearly, and the regression suite covers a 40,000-generation chain,
130,000 siblings, and adversarial overlapping cycles. The complete output is
also linear in graph size and can itself be large.

At an API or import boundary:

- validate body size, record counts, and identifier length before construction;
- run very large imports in a worker or background job instead of a
  latency-sensitive request handler;
- do not log complete issue arrays when identifiers are sensitive;
- serialize the `build()` result or its graph. The engine stores source entities
  in a private field that ordinary JSON serialization and object spread omit;
- use `Kinship.focus()` with an indexed source and a bounded budget for an individual view; and
- pass plain records or normal domain entities. Proxies and throwing getters
  are outside the supported input boundary.

The constructor retains the input reference and reads it on each `build()`.
Treat an instance as a short-lived build command; do not mutate its source while
reusing it.

## Renderer boundary

`kinship` produces semantic topology and biological lineage-depth hints. The
companion
[`@naviary-sanctuary/kinship-graph`](https://github.com/Naviary-Sanctuary/kinship-graph)
consumes this topology and owns:

- x/y placement and partner alignment;
- node occurrence duplication for a strict focus-centered ancestor chart;
- line routing through hidden family junctions;
- birth-date or domain-specific sibling ordering, zoom, selection, and visual
  styling.

Keeping canonical individuals in this package avoids duplicating domain
identity. If a renderer needs the same ancestor in multiple visual positions,
its view projection can create multiple occurrences that reference the same
`individualId`.

## Contract versioning

`schemaVersion: 1` covers only the graph topology contract. Changing node or
edge kinds, removing or renaming fields, changing their meaning, or changing
the opaque ID identity rules requires schema version 2. Adding optional
metadata or new issue codes does not.

Version `0.2.0` replaces the `0.1.x` functional `build`/query/Mermaid API. The
renderer-specific Mermaid export was removed intentionally; migrate to
`new Kinship(input).build()` and consume the returned nodes and edges.

The 1.0 candidate retains the 0.2.1 bulk API and graph schema version 1.
Beginning with the stable 1.0 release, incompatible public API changes require
a new major version. Focus scope metadata lives alongside the graph.

## Security and support

Security fixes target the current stable release line. Report vulnerabilities privately
as described in [`SECURITY.md`](./SECURITY.md). General bugs and feature
requests use the GitHub issue forms. Changes are recorded in
[`CHANGELOG.md`](./CHANGELOG.md).

## Development

```sh
bun install --frozen-lockfile
bun run check
```

The gate checks formatting, lint, strict types, Bun tests, an ESM build, and
Node.js consumption. The package has no runtime dependencies.

Run `bun run bench:production` for separate-process latency, peak RSS, output
size and indexed read counts across seven workloads, including 32 concurrent requests. Run `bun run build && bun
run test:sqlite` on Node.js 24 for the SQLite integration test. It checks the
query plan and compares results and rows returned before and after adding
100,000 unrelated birds. These tests run in the Node.js 24 CI job.

## MySQL qualification

The GitHub Actions CI workflow accepts `full_mysql_qualification=true` for the
two-hour qualification. It installs the benchmark-only client in
`benchmarks/mysql` and exercises the built npm tarball against MySQL 8.4.7.
Each read checks a consistent snapshot under concurrent writes; small, medium,
wide and over-budget families share a registry with 100,000 unrelated birds.
Arrivals are scheduled in groups of eight every 400 ms. The timer starts at
the group's scheduled arrival and ends after commit and JSON serialization.

A passing two-hour run must account for 144,000 requests, including expected
byte-limit rejections. Dropped requests, unexpected errors and inconsistent
pedigrees fail the gate. The overall and per-minute p99 limit is 250 ms.
The runner also checks latency by family size, index use, writer progress and
retained memory. Separate fault tests interrupt a live database read and verify
that a subsequent request succeeds on a one-connection pool. The report names
the tested package hash; the release workflow checks that hash before publishing.

To repeat the test, use a disposable `kinship_qualification` schema with an
account that can create and drop its own test tables. Set `KINSHIP_MYSQL_URL`
to the local connection URL and `KINSHIP_PACKAGE_ENTRY` to the unpacked
tarball's absolute `dist/index.js` path, then run:

```sh
npm ci --prefix benchmarks/mysql --ignore-scripts
node benchmarks/mysql/faults.mjs
node --expose-gc benchmarks/mysql/qualification.mjs --seconds=7200 --rate=20 --readers=8
```

Use `--seconds=60` for a smoke test. Only the full qualification exercises
sustained latency and post-warmup memory across the two hours.

## Contributing

See the
[contribution guide](https://github.com/Naviary-Sanctuary/kinship/blob/main/CONTRIBUTING.md)
and
[code of conduct](https://github.com/Naviary-Sanctuary/kinship/blob/main/CODE_OF_CONDUCT.md).

## License

[MIT](./LICENSE)
