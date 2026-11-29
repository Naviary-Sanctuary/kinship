# Security Policy

## Supported versions

Security fixes target the stable version available under the npm `latest` tag.
Reports against the 1.0 release candidate are also welcome.

## Reporting a vulnerability

Please use a
[private GitHub Security Advisory](https://github.com/Naviary-Sanctuary/kinship/security/advisories/new)
or email `window95pill@gmail.com`. Do not disclose an unpatched vulnerability
in a public issue.

Include the affected version, a minimal synthetic reproduction, impact, and any
known mitigations. Do not send real animal-owner, customer, clinical, or
laboratory data.

## Security boundary

`build()` operates synchronously in memory. `Kinship.focus()` performs bounded
reads through caller-supplied methods. The package contains no transport,
database driver or telemetry and has no runtime dependencies. Only topology
fields enter the returned graph. Focus boundary metadata includes the IDs of
known parent references just outside the traversal.

Deployers remain responsible for:

- accepting plain records from a validated trust boundary;
- limiting request/body size, record counts, and identifier length before
  calling the engine;
- enforcing caller visibility and consistent reads in both focus source methods;
- honoring the child-row limit in the storage query, cancelling driver work when
  the source signal fires, and configuring independent driver/socket timeouts;
- moving very large builds off a latency-sensitive server event loop;
- treating identifiers and issue messages as potentially sensitive data; and
- validating species, dates, identity provenance, and parentage evidence before
  treating a graph as authoritative.

The package does not verify DNA parentage, calculate kinship or inbreeding
coefficients, or provide clinical/genetic decision support.
