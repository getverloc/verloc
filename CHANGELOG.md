# Changelog

All notable changes to **verloc** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-11

### Added
- Native `/v1/audio/speech` and `/v1/audio/transcriptions` endpoints with Fish Audio and ElevenLabs adapters, opt-in operation gating, `MaxAudioBodyBytes` limits, gzip bypass, binary TTS streaming (pre-`200` validation and per-chunk idle write deadlines), per-million-character and per-audio-second pricing, and voice type exposure in `/v1/models`.
- Live in-flight inference streaming to the dashboard SSE hub (`request_start` and `request_complete` events plus periodic `in_flight` snapshot resync across all inference routes).
- Cached `models.dev` provider directory (`GET /dash/api/admin/catalog/providers`) and sandboxed monochrome SVG logo proxy (`GET /dash/api/admin/logo`).
- Multi-endpoint routing support allowing standard OpenAI-compatible providers to serve chat, System One, embeddings, images, speech, and transcription models under one provider registration with per-model operation enforcement.
- Inline `role: "system"` message support with optional turn-scoped `clear_at` on Anthropic Messages requests and token counting.
- `scripts/sync-agent-models.mjs` (`bun scripts/sync-agent-models.mjs`) to sync live `/v1/models` entries into local coding-agent registries with `.bak.agent-sync` backups.

### Changed
- Redesigned the embedded operations dashboard with square (`0px`) geometry (`Geist Pixel Square` and `Geist Mono`), responsive views, live in-flight state, updated history/time-range filters, and simplified provider/model editors backed by the `models.dev` directory or custom provider entry.
- Optimized core gateway hot paths across `internal/server/` (pure Go, zero new dependencies): top-level JSON scanning, SWAR string scanning, model splice, reasoning replay/stripping, and max-token capping without full decode; typed translation envelopes for OpenAI Chat, Anthropic Messages, and OpenAI Responses plus leaner SSE and binary audio streaming; lock-free atomic `modelCatalog` snapshots, indexed `ClientIdentity` allowlists with stack-hashed keys, zero-alloc cache eligibility/key helpers, reused multipart boundaries with pre-grown media/voice buffers, sharded/delta-drained metrics, alert/aggregator caching, and `sql.RawBytes` decoding for paginated request history.

### Fixed
- Return HTTP `502` instead of an empty `200` on voice transcription read/decode failure (previously masked by a shadowed `rerr`).
- Accept `messages` in `requestFilter`'s endpoint allowlist (`?endpoint=messages`).
- Preserve the `cache_hit` outcome in `safeOutcome` across persistence, recent logs, and live events.
- Show format-specific auth placeholders for voice providers in the admin UI.

## [1.0.1] - 2026-11-23

### Added
- Multi-arch (`linux/amd64`, `linux/arm64`) container image publishing to `ghcr.io/getverloc/verloc` on every SemVer release tag.
- SLSA build provenance attestations (`actions/attest-build-provenance`) for both release archives and GHCR container images.
- Docker image build verification job in CI alongside Go race tests and dashboard checks.
- Organization-wide governance, issue forms, PR template, `CODEOWNERS`, categorized release notes, CodeQL scanning, secret scanning with push protection, and Dependabot automation.

### Changed
- Migrated canonical repository, installer, and auto-updater defaults from `kunalkcube/verloc` to `getverloc/verloc` with seamless normalization for existing `v1.0.0` configurations.
- Updated `modernc.org/sqlite` to `v1.62.0` (Go `1.26+`), `alpine` runtime base image to `3.24`, and rebuilt embedded dashboard dependencies (React `19.3.1`, Recharts `3.11`, Lucide `1.77`, Vite `8.3.8`).
- Configured CI and release workflows to read the Go version directly from `go.mod`.

## [1.0.0] - 2026-11-23

### Added
- Canonical SemVer versioning (`VERSION`), build metadata injection, and in-app version visibility across the embedded operations dashboard.
- ETag-cached GitHub Releases update checker and checksum-verified, zero-data-loss in-place self-updater with rollback backup, graceful request draining, and PID-preserving restart.
- One-command installer (`install.sh`) with user/system service management (`systemd` / `launchd`), multi-stage non-root `Dockerfile`, and loopback-safe `docker-compose.yml`.
- Dial-time SSRF guard with DNS pinning and per-provider private-upstream opt-in, global speculative hedging concurrency caps (`max_hedges` up to 2), accurate streaming client-disconnect classification (`499`), cancellable rollup backfill shutdown, Anthropic SSE gzip bypass, and sanitized upstream 4xx error forwarding.

[1.1.0]: https://github.com/getverloc/verloc/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/getverloc/verloc/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/getverloc/verloc/releases/tag/v1.0.0
