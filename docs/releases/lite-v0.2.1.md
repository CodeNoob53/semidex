# Semidex Lite 0.2.1

Patch release with the same package code as 0.2.0; this release restores the
normal publishing path.

## Release provenance

- 0.2.0 was published from a local machine instead of the
  `publish-lite.yml` GitHub Actions workflow, so it has no npm provenance
  attestation. 0.2.1 is published by the workflow from a GitHub release and
  carries provenance again.
- 0.2.0 is deprecated on npm in favour of 0.2.1.

## Repository fixes

- The Diagnostics admin view
  (`src/shared/admin/ui-src/features/diagnostics/view.js`) was never
  committed: the root `.gitignore` rule `diagnostics/`, meant for the local
  doctor-report folder, also matched this source folder. The rule is now
  anchored to the repository root and the view is tracked, so the admin UI
  builds from a clean checkout and CI passes again.
- Regenerated the shared/cloud/local module classification manifest for the
  admin UI modules added since 0.1.9.

## Compatibility

No API, contract or behaviour changes from 0.2.0. See
[lite-v0.2.0.md](lite-v0.2.0.md) for the MCP bridge and Admin UI changes
that 0.2.1 also contains.
