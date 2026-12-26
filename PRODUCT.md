# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The studio owner is the primary and sole operator. They choose models, iterate across providers, and retrieve the resulting media without switching apps.

## Product Purpose

subq studio brings media generation and its follow-up work into one console. A successful session goes from model selection and prompt composition to a result the operator can inspect, rate, reuse, or retrieve later.

## Positioning

The studio replaces separate MuAPI, Replicate, and WaveSpeed generators and a separate dashboard. It unifies model discovery, job status, prompt enhancement, LoRA selection, run history, and file retrieval while preserving each model’s own inputs.

## Operating Context

- **Generate** is the workbench: browse models, compose or enhance prompts, add references and compatible LoRAs, and submit and monitor runs.
- **History** preserves past runs and enhancements for review, rating, and reuse. **Files** is where the operator manages uploads and retrieves archived media. **LoRAs** is the shared library for reusable weights and compatibility evidence.
- **Overview** summarizes balances, recorded spend, and activity; **Settings** covers provider readiness, catalog sync, and prompt-enhancement configuration.
- Outputs can feed sequential upscale or enhancement stages. The persisted browser queue resumes on return without resubmitting a stage that has already produced output.

## Capabilities and Constraints

- Preserve MuAPI, Replicate, and WaveSpeed as distinct integrations behind the shared generation workflow. Show model-specific inputs and distinguish missing credentials, provider errors, and job status.
- R2 is the only asset store. Results and History prefer the archived copy when available; distinguish an archive from a provider result rather than implying the two are interchangeable.
- Preserve existing run history and the relationship among models, prompts, outputs, and ratings. A failed history write must not break generation.
- The deployed studio is private and normally gated by Cloudflare Access. An explicitly open LAN deployment must disclose that the API gate is disabled.

## Brand Commitments

Keep the existing product name and casing: **subq studio**. Use the established workflow names: Generate, History, LoRAs, Files, Overview, and Settings.

## Evidence on Hand

`README.md` documents the consolidation, workflows, and operating constraints. `client/src/pages/` and `client/src/components/` show the implemented surfaces. Provider balances, spend, and ratings are operational data; use recorded values and label unavailable values rather than substituting fabricated metrics or examples as evidence.

## Product Principles

1. Make it possible to move across providers without rebuilding the workflow around each one.
2. Keep the inputs and outputs of past runs recoverable so the operator can build on what worked.
3. Distinguish job status, archive availability, and recorded cost so the operator knows what is complete and what still needs attention.

## Accessibility & Inclusion

WCAG 2.2 AA is a requirement for interface work, not a claim that the current implementation conforms.
