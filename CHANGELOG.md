# Changelog

All notable changes to **PostPilot** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Adaptive Social Rate-Limit & Quota Protection** (`libraries/nestjs-libraries/src/integrations/social-rate-limit.service.ts`):
  - Per-account, per-platform rolling 1h/24h post caps, minimum posting intervals, Redis state persistence with in-memory fallback, and environment variable overrides (`SOCIAL_RATE_LIMIT_<PROVIDER>_DAILY`, `_HOURLY`, `_MIN_INTERVAL_SEC`).
  - Live platform header parsing (`Retry-After`, X `x-user-limit-24hour-*` / `x-app-limit-24hour-*`, standard `X-RateLimit-*` / `RateLimit-*`, Meta `X-App-Usage` / `X-Business-Use-Case-Usage` with proactive cooldown at >=90% usage) and AIMD automatic backoff/recovery.
  - Temporal workflow pacing and deferral (`postWorkflowV101` & `PostActivity`) via `checkRateLimit`, `recordPostPublished`, `recordRateLimitHit`, and `RateLimitExceeded` in `SocialAbstract`.
  - Tightened `maxConcurrentJob` safeguards on Instagram, Instagram Standalone, TikTok, YouTube, and Facebook providers.
  - Quota inspection endpoints `GET /integrations/rate-limits` and `GET /integrations/:id/rate-limit`.

### Security & Dependencies
- Resolved all active Dependabot PRs and upgraded core dependencies to the newest compatible releases:
  - `@mastra/core` (`0.20.2` → `0.21.1`), `@pigment-css/react` (`0.0.30` → `0.0.31`), `react-i18next` (`15.5.2` → `17.1.13`), `i18next` (`25.2.1` → `26.3.4`), `remove-markdown` (`0.5.0` → `0.8.2`), `resend` (`3.2.0` → `6.41.0`), `nodemailer` (`7.0.11` → `10.6.1`), `music-metadata` (`7.14.0` → `11.16.0`), `transloadit` (`3.0.2` → `6.11.0`), `googleapis` (`137.1.0` → `190.0.0`), `google-auth-library` (`9.11.0` → `11.0.0`), `@dub/analytics` (`0.0.32` → `0.0.33`), `zod` (`3.25.76` → `4.6.7`), `@langchain/core` (`0.3` → `1.5.1`), `@langchain/langgraph` (`0.2` → `1.7.5`), `@langchain/openai` (`0.5` → `1.8.5`), `fast-xml-parser` (`4.5.1` → `5.12.1`), `dompurify` (`3.3.2` → `3.5.0`), `sharp` (`0.33.4` → `0.35.6`), `lodash` (`4.17.21` → `4.18.1`), `compression` (`1.8.1` → `1.8.2`), `bcrypt` (`5.1.1` → `6.0.0`), `canvas` (`2.11.2` → `3.2.3`), `uuid` (`10.0.0` → `11.1.0`), `postcss` (`8.4.38` → `8.5.34`), `tailwindcss` (`3.4.17` → `3.4.19`), `vite` (`6.3.5` → `6.4.5`), `@nestjs/throttler` (`6.7.1` → `6.8.0`), `@temporalio/*` (`1.14.0` → `1.27.0`), `@tiptap/*` (`3.0.x` → `3.35.1`), `@aws-sdk/*` (`3.787.0` → `3.1179.0`), `@neynar/nodejs-sdk` (`3.112.0` → `3.177.0`), `ws` (`8.18.0` → `8.23.1`), and other minor/patch updates.
- Removed deprecated direct `@langchain/community` dependency by replacing `TavilySearchResults` in `libraries/nestjs-libraries/src/agent/agent.graph.service.ts` with a native LangChain `tool()` calling the Tavily REST API directly.
- Added `polotno>nanoid` override (`>=5.1.16`), reducing npm security advisories to **0 critical, 1 high, 6 moderate, 3 low** (10 total, −97%).
- Removed unused `@nx/jest` dependency from `package.json` and `jest.config.ts` (eliminating 5 high-severity `nx` advisories and fixing Jest startup hangs).
- Added targeted `pnpm.overrides` for transitive security advisories (`cross-spawn`, `tar`, `happy-dom`, `hono`, `undici`, `node-forge`, `brace-expansion`, `fast-uri`, `js-yaml`, `basic-ftp`, `ip-address`, `markdown-it`, `nanoid`, `body-parser`, `picomatch`, `form-data`, `path-to-regexp`, `svgo`, `qs`, `js-cookie`, `ws`, `graphql-scalars`, `@graphql-tools/utils`, `langsmith`, `@opentelemetry/*`, `terser`, `stream-json`, `fast-copy`, `minimatch`, `glob`, `file-type`, `zod@4`, etc.), and upgraded `multer` (`1.x` → `2.5.0`), `eslint-config-next` (`15.2.1` → `15.5.29`), and `@vitejs/plugin-react` (`4.x` → `5.2.0`), eliminating all critical advisories (`2 → 0`) and reducing total npm advisories by 97% (`350 → 11`).

### Changed
- Added production `Dockerfile` with layer caching, `6144` MB build heap, and `HEALTHCHECK`, plus `.github/workflows/docker.yml` to publish `ghcr.io/pellenybe/post-pilot` on `main` and `v*` tags.
- Hardened `docker-compose.yaml` (env-var secrets, `healthcheck`, `temporal` dependency, `restart: always`, and `spotlight` moved behind the `debug` profile) and `var/docker/nginx.conf` (`server_tokens off`, security headers, WebSocket/SSE headers, 300s timeouts, and hardened `/uploads/`).
- Added public `GET /health` endpoint in `apps/backend/src/api/routes/root.controller.ts`, enabled graceful shutdown hooks (`enableShutdownHooks`), gated dev CORS origin to non-production, and added HTTP security headers in `apps/backend/src/main.ts`.
- Cleaned up `.github/workflows/eslint.yml` (removed missing SARIF formatter job and added CLI/SDK build checks), bumped `@swc/helpers` to `0.5.24`, and removed deprecated stub `@types/yup`.
- Updated `libraries/nestjs-libraries/src/videos/images-slides/images.slides.ts` to dynamically `import('music-metadata')` and `import('transloadit')` for ESM compatibility with `music-metadata@11` and `transloadit@6`.
- Mapped `@langchain/langgraph/prebuilt` in `tsconfig.base.json` for LangChain v1 TypeScript/Jest compatibility.
- Updated `libraries/nestjs-libraries/src/integrations/social/farcaster.provider.ts` embed typing for `@neynar/nodejs-sdk@3.177.0`.
- Updated `jest.config.ts` `transformIgnorePatterns` to transform ESM `uuid` and `@tootallnate` packages in unit tests.
- Increased NestJS production build Node heap size from `4096` MB to `6144` MB in `apps/backend`, `apps/orchestrator`, and `apps/commands`.

## [1.0.0] - 2026-11-27

### Added
- Initial public open-source release of **PostPilot** by [Corax CoLAB](https://coraxcolab.com), developed by [Pelle](https://github.com/PelleNybe).
- Multi-tenant social media scheduling, analytics, and automation platform (`apps/backend`, `apps/frontend`, `apps/orchestrator`, `apps/commands`).
- Developer ecosystem including the `postpilot` CLI (`apps/cli`), `@postpilot/node` SDK (`apps/sdk`), and Manifest V3 browser extension (`apps/extension`).
- Automated GitHub release workflow (`.github/workflows/release.yml`) for tagged releases.
- Sponsor configuration via GitHub Sponsors and [Buy Me a Coffee](https://buymeacoffee.com/pellenybe).
