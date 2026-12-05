# Cloudflare Security Audit — Project Skill

Adapted from Cloudflare's open-source security-audit-skill methodology. Use this when reviewing this repository or its Cloudflare Worker/backend.

## Goal
Find demonstrated security boundary failures, document evidence and impact, and recommend the smallest effective fix. This skill is guidance, not authorization to modify code or probe deployed infrastructure.

## Review workflow
1. Identify repository, reviewed commit, scope, architecture, trust boundaries, public inputs, authentication/authorization, storage, and external integrations.
2. Build a coverage checklist by subsystem and attack surface; explicitly record exclusions and unknown deployment facts.
3. Inspect source systematically: authentication and access control, CORS/CSRF, input validation, injection/XSS, secrets, webhook verification/replay, rate limits and resource exhaustion, data isolation/privacy, caching, dependency/CI supply chain, Cloudflare bindings/configuration, and error handling.
4. For each candidate, identify attacker principal, accepted input/action, intended control, boundary crossed, affected resource, and concrete result. Checklist deviations alone are not vulnerabilities.
5. Adversarially validate candidates from source and bounded local tests. Do not probe production endpoints or shared infrastructure. Run target-controlled code only in an OS-enforced sandbox with networking disabled, sanitized environment, read-only source, scratch-only writes, and resource limits. If unavailable, static review only; mark execution-dependent items as needing validation.
6. Classify each lead as confirmed, needs-validation (specific missing evidence; no severity), or rejected. Severity only for confirmed impact and no higher than demonstrated consequences.
7. Independently re-check source claims, consolidate duplicates, and report findings with file/line evidence, impact, prerequisites, smallest effective remediation, and regression-test suggestion.
8. State reviewed commit, scope, coverage, limitations, and remaining gaps. Never claim exhaustive coverage from a single pass.

## Project-specific areas
- Worker routes and ADMIN_TOKEN/Bearer handling
- CORS origin allowlist and browser-facing appeal/comment/news flows
- Telegram webhook secret and bot-token handling
- Turnstile verification and hostname validation
- D1 query parameterization, authorization per record, and data retention
- Request/body/upload limits and rate-limit correctness
- Admin UI DOM rendering and stored/reflected XSS
- GitHub Actions permissions, pinned actions, secrets exposure, deployment configuration
- Cloudflare Worker bindings, public workers.dev exposure, headers and cache policy

## Rules
- Read-only audit by default; propose changes, do not edit production source without explicit approval.
- Do not expose or reproduce secrets; report only variable names and safe evidence.
- Do not infer Cloudflare dashboard settings or deployed behavior from repository files alone.
- Keep reports concise, reproducible, and evidence-based.