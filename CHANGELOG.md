# Changelog

All notable changes are documented here. This project follows Semantic
Versioning.

## [1.0.0-rc.2] - Qualification build

- Limit focused results to 1 MiB of compact UTF-8 JSON by default and focused topology IDs to 256 UTF-8 bytes.
- End focused calls on the request deadline or caller abort even when a source ignores its signal.
- Qualify the packed artifact against MySQL 8.4.7 under sustained mixed load and concurrent writes, with separate database timeout and connection-loss drills.

## [1.0.0-rc.1] - Release candidate

- Added bounded, generation-by-generation pedigree reads through
  `Kinship.focus()`, with source cancellation, an individual budget and
  explicit metadata for parent references at the traversal boundary.
- Preserved the 0.2.1 bulk API and graph schema version 1 while reducing
  temporary allocations in graph and family assembly.
- Added workload measurements for million-record indexed sources, deep and wide
  graphs, high fan-out, and cyclic input. CI also tests indexed reads with SQLite
  and executes the packed TypeScript consumer.

## [0.2.1] - 2026-11-29

### Fixed

- Kept source entities private during engine serialization and object spread.
- Read each topology field once per build so domain entity getters supply the
  same values for validation and graph construction.
- Included cycles alongside cross-record role conflicts and identified the
  records involved in conflicting declarations.
- Published the same tarball installed and tested by the release workflow.
- Updated the development formatter to remove two advisories in its worker
  dependency.

### Documentation

- Corrected the installation guide for the published `0.2.x` API and added a
  runnable pedigree example with warning and error cases.
- Clarified that direct domain-entity input remains subject to Kinship's
  cross-record invariants.
- Documented caller-owned active/history Pair selection and the requirement to
  serialize build results rather than the input-retaining engine instance.

## [0.2.0] - 2026-07-24

### Added

- `Kinship` class API for direct Parrot arrays or `{ parrots, pairs }` input.
- Renderer-neutral individual, family-junction, partner-edge, child-edge, and
  disconnected-component output.
- Structured, JSON-safe validation issues and unresolved reference nodes.
- Deterministic opaque graph IDs and lineage-depth hints.
- Node.js package smoke testing, CI matrices, trusted-publishing workflow, and
  security/interoperability documentation.
- Packed-artifact type checks for both NodeNext and bundler module resolution.
- Static GitHub Actions workflow validation in CI.

### Changed

- Biological parent fields are authoritative; Pair records only supplement
  partner history.
- Parentage cycle reporting now returns one deterministic witness per cyclic
  strongly connected component.
- Reproductive father/mother and male/female roles are enforced across the
  complete input, not only inside one family.
- Component assignment uses an integer-index disjoint-set representation to
  avoid per-node adjacency sets.
- Builds use the TypeScript compiler directly and publish ESM plus declaration
  and source-map files.

### Security

- Invalid runtime gender values now fail validation instead of silently
  becoming `unknown`.
- Overlapping cycle diagnostics no longer exhibit quadratic memory growth.
- Issue sort keys are serialized once instead of once per comparison.
- Clean-source package creation always builds `dist` through `prepack`.
- Sparse arrays fail with one bounded diagnostic and caller-supplied collection
  iterators or reducers are never executed during validation.
- Releases reject mismatched SemVer prerelease metadata and revalidate the
  installable packed artifact before publishing.
- Prereleases publish under the npm `next` tag instead of replacing `latest`.

### Removed

- The `0.1.x` functional build/query API and renderer-specific Mermaid export.

## [0.1.1] - Legacy

Last published release of the original functional pedigree toolkit.
