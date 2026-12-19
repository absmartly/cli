# Experiments Import, Switchback, Holdout and FST Implementation Plan [FT-2747]

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Ticket:** FT-2747 - abs CLI: experiments import command, plus switchback, holdout and fully sequential support

**PR Title Format:** `feat(experiments): <description> (FT-2747)`

**Goal:** Add `abs experiments import` for `POST /v1/experiments/import` (historical experiments with a timeline), and teach templates, `create` flags and the serializer switchback, holdout and fully sequential (FST) experiments, so absmartly/create_experiment can call `abs experiments import` instead of scraping `abs --dry-run experiments create`.

**Architecture:** The import command reuses the existing create body builder (`buildPayloadFromTemplate`) and then transforms the create body into an import body (drop create-only fields, add iteration/source/seeds/datasource, swap inline screenshots for uploaded IDs, attach a `timestamps` map built from a new `## Timeline` template section). Switchback, holdout and analysis-type rules live in three small pure modules under `src/api-client/payload/` that both the template builder (`builder.ts`) and the flags builder (`build-from-options.ts`) call, so the two create paths cannot drift. A small `abs switchback-clusters` command group covers cluster list/get/create/archive/link.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), commander, vitest, js-yaml frontmatter, axios http client with the global `--dry-run` interceptor.

**Spec:** the FT-2747 task brief (orchestrator prompt) plus the backend contract in absmartly/abs: `office/backend/src/controllers/experiments/ExperimentImportBody.ts`, `ExperimentImportController.ts`, `ExperimentCreateController.ts`, `lib/validation/experiment.js`, `lib/validation/switchbacks.ts`, `controllers/SwitchbackClusterController.ts`, and the reference mapping in absmartly/create_experiment `create_experiment/importing.py` (branch `feat/import-history-endpoint`).

## Global Constraints

- Install with `bun install`; verify with `npm run typecheck`, `npm run lint`, `npm test`, `npm run format` (Prettier on `src/**/*.ts` only; never run Prettier on README/markdown).
- Import body = create body MINUS `state` (unless `--state` given), `note`, `template_permission`, `template_description`, `template_iteration`, `parent_experiment_id`, `parent_experiment_iteration`, all `holdout_*` (incl. `holdout_participation`); PLUS `iteration` (int 1..32767, required), `nr_variants`, `percentages`, `type` (`test`|`feature`), `source` (<=128 chars), `seed`/`traffic_seed` (`^-?\d{1,19}$`), `datasource_id` (int >=1), `custom_section_field_values`, `variant_screenshots` (only `screenshot_file_upload_id`), `timestamps` (required).
- `timestamps` keys: `create` (required), `ready`, `development`, `start`, `full_on` (+`full_on_variant` int >=1), `stop` (+`reason` id or text), `archive`, `unarchive`, each `{user_id, at, note?}`; `comment`: array, max 100, `{user_id, at, note (non-blank), reply_to?}` where `reply_to` = zero-based index of an EARLIER TOP-LEVEL comment.
- `at` must match `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$` (case-insensitive) and must not be in the future.
- Import responses: `{ok, experiment, experiment_note, errors}`; 422 `{ok:false, errors}`; 409 for existing name+iteration.
- Switchback body: `randomization_type: "switchback"`, `switchback_cluster: {switchback_cluster_id}`, `switchback_cluster_values: string[]`, `switchback_period_interval` (whole hours, `^\d+h$`), `switchback_duration_interval` (whole hours, multiple of period, >= 6 periods), `switchback_burn_in` (required), optional `switchback_burn_out`, `switchback_carryover`, `switchback_estimand` (`event_weighted`|`period_weighted`), `switchback_design_type` (`balanced_block` only). Never send `unit_type`, `audience`, `audience_strict`, `percentages`, `switchback_start_at` on a switchback; `analysis_type` and `secondary_metric_analysis_type` must be `fixed_horizon`; `percentage_of_traffic` must be 100; every secondary metric must be `type: "guardrail"`.
- Analysis types: primary `fixed_horizon|group_sequential|fully_sequential`; secondary `fixed_horizon|fully_sequential`. FST sends no `minimum_detectable_effect` and no `group_sequential_*`; optional `fully_sequential_max_duration_interval`. GST must not get the `6w` max-duration default when an MDE is set (422 "Minimum detectable effect and max runtime cannot both be defined").
- Holdout body: `type: "holdout"`, `holdout_type` `full` (2 variants) | `all_full_on` (3 variants), held-out arm(s) integers 1-10 (both held-out arms together <= 10), percentages sum to 100, `holdout_duration_months` 3|6|12|null, `holdout_restart_automatically` boolean (true requires a duration), `holdout_inclusion` `opt_out` (default) | `opt_in`; no `development` state; no variant screenshots; no analysis fields (as the web form). `holdout_participation: [{holdout_experiment_id, mode: "in"|"out"}]` only on regular unit-randomized `test` experiments.
- Do not auto-create switchback clusters in create/import; resolve `switchback_cluster` by name or id only.
- Release: this PR carries its own minor bump (1.18.0 -> 1.19.0) as its last commit.

## Review Focus

1. A template exported by `abs experiments get -o template` from a switchback/FST/holdout experiment re-creates the same configuration (round-trip) — owned by Task 8 (`roundtrip` test).
2. `--dry-run` on import with inline screenshots must print the import body and exit 0 without attempting the upload (an upload POST would otherwise raise DryRunError before the import request is shown) — owned by Task 7.
3. Timeline comment text containing `## ` or `### ` headings or `key: value` lines must stay comment text, not become new sections, custom fields or entry metadata — owned by Task 4.
4. A GST template that sets `minimum_detectable_effect` must not get the default `group_sequential_max_duration_interval` (today's code always adds `6w` → 422) — owned by Task 1.
5. A timeline time without an offset (`2024-01-01T10:00:00`) or a date-only value must be rejected locally with the entry named, not silently read as local time — owned by Task 4.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/api-client/payload/analysis.ts` (new) | `applyAnalysisFields` — one place for analysis-type defaults/exclusions |
| `src/api-client/payload/switchback.ts` (new) | switchback input validation + payload shaping |
| `src/api-client/payload/holdout.ts` (new) | holdout input validation + payload shaping, holdout participation parsing |
| `src/api-client/template/timeline.ts` (new) | parse `## Timeline` body into `TimelineEntry[]` |
| `src/api-client/payload/import-timestamps.ts` (new) | `TimelineEntry[]` + user lookup → import `timestamps` map |
| `src/api-client/payload/import-body.ts` (new) | create body → import body |
| `src/core/experiments/import.ts` (new) | orchestration: build, upload screenshots, call API |
| `src/commands/experiments/import.ts` (new) | commander command |
| `src/core/switchback-clusters/*`, `src/commands/switchback-clusters/index.ts` (new) | cluster command group |
| `src/api-client/template/parser.ts`, `payload/builder.ts`, `payload/build-from-options.ts`, `template/build-from-template.ts`, `template/serializer.ts`, `template/generator.ts`, `api-client.ts`, `commands/experiments/create.ts`, `core/experiments/create.ts`, `core/experiments/update.ts`, `commands/experiments/index.ts`, `program.ts`, `api-client/index.ts`, `core/experiments/index.ts`, `README.md`, `package.json` | modified |

Tests sit next to each file as `*.test.ts` (repo convention).

---

### Task 1: Analysis types — fully sequential support and the GST MDE fix

**Files:**
- Create: `src/api-client/payload/analysis.ts`, `src/api-client/payload/analysis.test.ts`
- Modify: `src/api-client/payload/builder.ts` (analysis block, `KNOWN_TEMPLATE_KEYS`), `src/api-client/payload/build-from-options.ts` (analysis block), `src/api-client/template/parser.ts` (`ExperimentTemplate` fields), `src/core/experiments/create.ts`, `src/commands/experiments/create.ts`, `src/core/experiments/update.ts`, `src/commands/experiments/update.ts`, `src/api-client/api-client.ts:347-355` (use the shared defaults)

**Interfaces:**
- Produces:
  ```ts
  export const PRIMARY_ANALYSIS_TYPES = ['fixed_horizon', 'group_sequential', 'fully_sequential'] as const;
  export const SECONDARY_ANALYSIS_TYPES = ['fixed_horizon', 'fully_sequential'] as const;
  export interface AnalysisInput {
    analysisType?: string; secondaryMetricAnalysisType?: string;
    minimumDetectableEffect?: string;
    groupSequentialFutilityType?: string; groupSequentialAnalysisCount?: string;
    groupSequentialMinAnalysisInterval?: string; groupSequentialFirstAnalysisInterval?: string;
    groupSequentialMaxDurationInterval?: string;
    fullySequentialMaxDurationInterval?: string;
  }
  /** Writes analysis_type, secondary_metric_analysis_type, MDE, group_sequential_* / fully_sequential_* into payload. Throws on invalid combos; returns warnings. */
  export function applyAnalysisFields(payload: Record<string, unknown>, input: AnalysisInput): string[];
  /** For updates: null the fields the new analysis type forbids. */
  export function analysisTypeResetFields(analysisType: string): Record<string, null>;
  ```
- New `ExperimentTemplate` keys: `secondary_metric_analysis_type?: string; fully_sequential_max_duration_interval?: string`.
- New create flags: `--analysis-type` help lists `fully_sequential`; `--secondary-analysis-type <type>`; `--fs-max-duration-interval <interval>`. `CreateFromOptionsInput`/`CreateExperimentFromOptionsParams` gain `secondaryMetricAnalysisType`, `fullySequentialMaxDurationInterval`.

Rules (`applyAnalysisFields`): default primary `group_sequential`; unknown primary/secondary → throw listing allowed values. `fully_sequential`: no MDE (if given → warning "minimum_detectable_effect is ignored for fully_sequential"), no `group_sequential_*` (if any given → same style warning), set `fully_sequential_max_duration_interval` only if given. `group_sequential`: futility/min/first defaults as today; max-duration default `6w` only when neither an MDE nor an explicit max-duration is given; explicit MDE + explicit max-duration → throw `"minimum_detectable_effect and group_sequential_max_duration_interval cannot both be set"`. `fixed_horizon`: MDE kept, no `group_sequential_*`, `fully_sequential_max_duration_interval` given → throw. `fully_sequential_max_duration_interval` with non-FST primary → throw.

- [ ] **Step 1: Write failing tests** in `analysis.test.ts`:
  - `it('defaults to group_sequential with 6w max duration when no MDE')` → payload has `group_sequential_max_duration_interval: '6w'`, `group_sequential_futility_type: 'binding'`.
  - `it('omits the 6w default when an MDE is given')` → `minimum_detectable_effect: '5'`, no `group_sequential_max_duration_interval` key.
  - `it('rejects an explicit MDE together with an explicit GST max duration')` → throws `/cannot both be set/`.
  - `it('builds fully_sequential without MDE or group_sequential fields')` → input `{analysisType:'fully_sequential', minimumDetectableEffect:'5', fullySequentialMaxDurationInterval:'8w'}` → payload `{analysis_type:'fully_sequential', fully_sequential_max_duration_interval:'8w'}`, no key matching `/^group_sequential_|minimum_detectable_effect/`, one warning.
  - `it('accepts secondary_metric_analysis_type fully_sequential and rejects group_sequential')`.
  - `it('rejects fully_sequential_max_duration_interval for non-FST primary')`.
  - `it('analysisTypeResetFields nulls GST fields and MDE for fully_sequential')`.
  - In `builder.test.ts`: `it('does not warn about unknown fields for FST keys')` and `it('omits 6w max duration for GST template with MDE')`. In `build-from-options.test.ts`: the same MDE case via flags.
  - In `core/experiments/update.test.ts`: `it('nulls group_sequential fields when switching to fully_sequential')`.
- [ ] **Step 2:** `npx vitest run src/api-client/payload src/core/experiments/update.test.ts` → FAIL (module not found / assertions).
- [ ] **Step 3:** Implement `analysis.ts`; replace the analysis blocks in `builder.ts` (keep the `experimentType !== 'feature'` guard) and `build-from-options.ts` with `applyAnalysisFields`; add the keys to `KNOWN_TEMPLATE_KEYS` and `ExperimentTemplate`; wire the new create flags through `core/experiments/create.ts`; in `buildUpdateChanges` merge `analysisTypeResetFields(params.analysisType)` before the new value; make `restartExperiment` use the constants from `defaults.ts`.
- [ ] **Step 4:** Re-run → PASS.
- [ ] **Step 5:** Commit `feat(experiments): support fully sequential analysis and drop GST max-duration default with MDE (FT-2747)`.

### Task 2: Switchback experiments (template keys, flags, cluster resolution)

**Files:**
- Create: `src/api-client/payload/switchback.ts`, `src/api-client/payload/switchback.test.ts`
- Modify: `src/api-client/api-client.ts` (cluster methods), `src/api-client/types.ts` (`SwitchbackCluster`), `src/api-client/payload/resolver.ts` (`ResolverContext.switchbackClusters?`), `src/api-client/template/build-from-template.ts` (fetch clusters only when `randomization_type === 'switchback'`), `builder.ts`, `build-from-options.ts`, `parser.ts`, create command + core

**Interfaces:**
- Produces:
  ```ts
  // api-client.ts
  listSwitchbackClusters(options?: { archived?: boolean; search?: string; items?: number; page?: number }): Promise<SwitchbackCluster[]>; // GET /switchback_clusters → 'switchback_clusters'
  getSwitchbackCluster(id: number): Promise<SwitchbackCluster>;           // GET /switchback_clusters/:id → 'switchback_cluster'
  createSwitchbackCluster(data: { name: string; description: string }): Promise<SwitchbackCluster>; // POST
  archiveSwitchbackCluster(id: number, unarchive?: boolean): Promise<void>; // PUT /switchback_clusters/:id/archive {archive}
  // types.ts
  export interface SwitchbackCluster { id: number; name: string; description: string; archived: boolean; configuration_frozen?: boolean;
    unit_types?: Array<{ unit_type_id: number; attribute_path: string }>; goals?: Array<{ goal_id: number; property_path: string | null }>; }
  // switchback.ts
  export interface SwitchbackInput { cluster: string; clusterValues?: string[]; period?: string; duration?: string;
    burnIn?: string; burnOut?: string; carryover?: string; estimand?: string; }
  export function isSwitchback(randomizationType: string | undefined): boolean; // throws if not unit|switchback|undefined
  /** Validates and writes switchback_* fields, strips unit_type/audience/audience_strict/percentages, forces fixed_horizon (throws if another analysis type was explicitly requested), enforces traffic 100 and guardrail-only metrics. */
  export function applySwitchbackFields(payload: Record<string, unknown>, input: SwitchbackInput,
    clusters: Array<{ id: number; name: string }>, opts: { explicitAnalysisType?: string; explicitSecondaryAnalysisType?: string }): void;
  ```
- Template keys (frontmatter or section): `randomization_type`, `switchback_cluster` (name or id), `switchback_cluster_values` (YAML list or comma string), `switchback_period`, `switchback_duration`, `switchback_burn_in`, `switchback_burn_out`, `switchback_carryover`, `switchback_estimand`.
- Create flags: `--randomization-type <unit|switchback>`, `--switchback-cluster <name|id>`, `--switchback-cluster-values <csv>`, `--switchback-period <h>`, `--switchback-duration <h>`, `--switchback-burn-in <dur>`, `--switchback-burn-out <dur>`, `--switchback-carryover <dur>`, `--switchback-estimand <event_weighted|period_weighted>`.

Validation (local, mirrors server messages): cluster required; period `^\d+h$` and > 0; duration required, `^\d+h$`, multiple of period, >= 6 periods (the server requires it); burn-in required; burn-in, burn-out and carryover are passed through as written (the server owns the duration grammar), except that a burn-in shorter than the carryover is rejected when both use the same unit; `switchback_design_type` always `balanced_block`; secondary metrics with a non-guardrail type → throw `"Switchback experiments only support guardrail metrics; move secondary/exploratory metrics to guardrail_metrics"`; `percentage_of_traffic` other than 100 → throw. `randomization_type: unit` with any switchback key → throw. A feature (`type: feature`) switchback → throw.

- [ ] **Step 1: Failing tests** (`switchback.test.ts`): `it('writes cluster id resolved by name')` → `switchback_cluster: {switchback_cluster_id: 7}`; `it('drops unit_type, audience, audience_strict and percentages')`; `it('forces fixed_horizon and removes group_sequential fields')`; `it('rejects an explicit fully_sequential analysis type')`; `it('rejects a period that is not whole hours')` (`'90m'`); `it('rejects a duration shorter than 6 periods')` (`period 6h, duration 30h`); `it('rejects a duration that is not a multiple of the period')`; `it('rejects non-guardrail secondary metrics')`; `it('rejects an unknown cluster with the available names')`; `it('rejects switchback keys on a unit experiment')`. Builder test: template with the frontmatter keys produces the full switchback body and no "Unknown template field" warnings. Options test: the flags produce the same body. `build-from-template.test.ts`: `listSwitchbackClusters` called only for switchback templates. `api-client.test.ts`: the four cluster methods hit the right paths.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement; call `applySwitchbackFields` after `applyAnalysisFields` and after metrics are built in both builders.
- [ ] **Step 4:** run → PASS.
- [ ] **Step 5:** Commit `feat(experiments): switchback template keys and create flags (FT-2747)`.

### Task 3: Holdouts and holdout participation

**Files:**
- Create: `src/api-client/payload/holdout.ts`, `src/api-client/payload/holdout.test.ts`
- Modify: `builder.ts`, `build-from-options.ts`, `parser.ts`, `build-from-template.ts` (resolve participation names), create command (+ new `--type <test|feature|holdout>` flag, default from `getDefaultType()`) + core

**Interfaces:**
- Produces:
  ```ts
  export interface HoldoutInput { holdoutType?: string; holdoutPercentage?: number; percentages?: string;
    durationMonths?: number | null; restartAutomatically?: boolean; inclusion?: string; }
  /** Builds the full holdout body part: holdout_* fields, nr_variants, variants (if none given), percentages; strips analysis fields; validates. */
  export function applyHoldoutFields(payload: Record<string, unknown>, input: HoldoutInput, hasExplicitVariants: boolean): void;
  export interface HoldoutParticipationEntry { holdout: string; mode: 'in' | 'out' }
  /** Parses "name-or-id:in|out" strings. */
  export function parseHoldoutParticipation(values: string[]): HoldoutParticipationEntry[];
  ```
- Template keys: `holdout_type`, `holdout_percentage` (held-out % per held-out arm, derives `percentages` like the web form: `full` → `n/100-n`, `all_full_on` → `n/n/100-2n`), `holdout_duration_months` (`3|6|12`, or `none`/`null`/omitted → null), `holdout_restart_automatically` (bool, default false), `holdout_inclusion` (`opt_out` default | `opt_in`), `holdout_participation` (list of `holdout:mode`).
- Create flags: `--type`, `--holdout-type`, `--holdout-percentage <n>`, `--holdout-duration-months <3|6|12>`, `--holdout-restart-automatically`, `--holdout-inclusion <opt_out|opt_in>`, `--holdout-participation <holdout:mode...>`.

Rules: default variant names when the template has none: `full` → `held_out`, `normal`; `all_full_on` → `held_out`, `full_on_only`, `normal`. Explicit variant count must equal the arm count. `holdout_percentage` wins over `percentages`; without it `percentages` is validated (so the parser's `50/50` default fails with a hint to set `holdout_percentage`). Throw on: state `development`, any variant screenshot, restart true without duration, invalid inclusion/duration/type, held-out arm outside 1-10, both held-out arms > 10, sum != 100. Analysis fields are removed for holdouts, like features. `holdout_participation` on `type` other than `test`, or on a switchback → throw; holdout refs resolved with `client.resolveExperimentId` to `{holdout_experiment_id, mode}`. Holdout keys on a non-holdout → throw.

- [ ] **Step 1: Failing tests:** `it('builds a full holdout from holdout_percentage 5')` → `percentages:'5/95'`, `nr_variants:2`, variants `held_out/normal`, `holdout_inclusion:'opt_out'`, `holdout_restart_automatically:false`, `holdout_duration_months:null`, no `analysis_type`; `it('builds all_full_on with 3 arms')` → `'5/5/90'`; `it('rejects all_full_on held-out arms over 10% together')` (`percentages: 6/5/89`); `it('rejects restart without duration')`; `it('rejects development state')`; `it('rejects the default 50/50 split with a holdout_percentage hint')`; `it('rejects screenshots on a holdout')`; `it('parses holdout participation entries')` and rejects `foo:maybe`; builder test: `holdout_participation` resolved to ids on a test, rejected on a feature; options test for the flags.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS.
- [ ] **Step 5:** Commit `feat(experiments): holdout template keys and create flags (FT-2747)`.

### Task 4: `## Timeline` template section parser

**Files:**
- Create: `src/api-client/template/timeline.ts`, `src/api-client/template/timeline.test.ts`
- Modify: `src/api-client/template/parser.ts` (stop section splitting at `## Timeline`; set `template.timeline`), `builder.ts` (`timeline` is a known key; create warns `"Timeline is only used by experiments import and is ignored"`)

**Interfaces:**
- Produces:
  ```ts
  export const TIMELINE_ACTIONS = ['create','ready','development','start','full_on','stop','archive','unarchive','comment'] as const;
  export type TimelineAction = (typeof TIMELINE_ACTIONS)[number];
  export interface TimelineEntry { action: TimelineAction; time: string; /* ISO as written */ user?: string; id?: string;
    reply_to?: string; full_on_variant?: number; reason?: string; note?: string; }
  export function parseTimeline(content: string): TimelineEntry[];
  export function isFullTimestamp(value: string): boolean; // the backend FULL_TIMESTAMP regex
  ```
- `ExperimentTemplate.timeline?: TimelineEntry[]`.

Format: `## Timeline` consumes the rest of the document (it must be the last section, so comment text may contain `## ` headings). Entries start at `### <action>` where action is in `TIMELINE_ACTIONS` (case-insensitive); other `###` lines are note text. Leading `key: value` lines immediately after the heading with keys in {`time`, `user`, `id`, `reply_to`, `full_on_variant`, `reason`, `note`} are metadata; the first other non-blank line starts the note body, which runs to the next entry heading, trimmed. A `note:` key and body text are joined with a blank line. Errors (throw, naming the entry as `timeline entry N (action)`): missing `time`, `time` not a full timestamp with offset, `full_on_variant` not an integer >= 1.

- [ ] **Step 1: Failing tests:** parses the README example (create/ready/development/comment/start/full_on/stop); `it('keeps ## and ### headings and key: value lines inside comment text')`; `it('rejects a time without an offset')` (`2024-01-01T10:00:00` → `/timeline entry 1 \(create\).*offset/`); `it('rejects date-only times')`; `it('reads id and reply_to on comments')`; `it('custom field sections before Timeline still parse')` (parser test); `it('create warns that the timeline is ignored')` (builder test).
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(experiments): parse a Timeline section in experiment templates (FT-2747)`.

### Task 5: Timeline → import `timestamps`

**Files:**
- Create: `src/api-client/payload/import-timestamps.ts`, `src/api-client/payload/import-timestamps.test.ts`

**Interfaces:**
- Consumes: `TimelineEntry` (Task 4).
- Produces:
  ```ts
  export interface ImportStamp { user_id: number; at: string; note?: string }
  export interface ImportTimestamps { create: ImportStamp; ready?: ImportStamp; development?: ImportStamp; start?: ImportStamp;
    full_on?: ImportStamp & { full_on_variant: number }; stop?: ImportStamp & { reason: string | number };
    archive?: ImportStamp; unarchive?: ImportStamp; comment?: Array<ImportStamp & { note: string; reply_to?: number }>; }
  export const MAX_IMPORT_COMMENTS = 100;
  export function buildImportTimestamps(entries: TimelineEntry[], opts: {
    resolveUser: (ref: string) => number; defaultUserId: number; now: Date; }): { timestamps: ImportTimestamps; warnings: string[] };
  /** Collects distinct user refs so the caller can resolve them in one batch. */
  export function timelineUserRefs(entries: TimelineEntry[]): string[];
  export function parseTimestampsOverride(value: string): ImportTimestamps; // JSON text or @file
  ```

Mapping (mirrors `importing.py`): `at` written as `new Date(time).toISOString()`; lifecycle actions appear at most once (duplicate → throw); a lifecycle time in the future → throw; no `create` entry → synthesize `create` one hour before the earliest entry, attributed to the default user, with a warning; `stop.reason` numeric string → number, missing → `"operational_decision"` with a warning; `full_on` without `full_on_variant` → throw. Comments: blank notes skipped with a warning; sorted by time (stable); clamped into `[create.at, now]` with a warning when moved; > 100 → throw; `reply_to` resolves the referenced `id` to the comment index, replies to replies flatten to the top-level parent, a reply's `at` is raised to at least its parent's; unknown `reply_to` id → reply dropped to top-level with a warning. Entries without `user` get `defaultUserId`.

- [ ] **Step 1: Failing tests:** full mapping of a 7-entry timeline (exact expected object); `it('flattens a reply to a reply onto the top-level comment')` (3 comments a, b→a, c→b ⇒ `reply_to` 0 and 0); `it('sorts comments by time and recomputes reply indexes')`; `it('clamps comments before create')`; `it('rejects a future lifecycle time')`; `it('rejects duplicate start entries')`; `it('rejects more than 100 comments')`; `it('synthesizes create when missing')`; `it('uses the default user when user is absent')`; `parseTimestampsOverride` reads `@file` and inline JSON, rejects non-object JSON.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(experiments): build import timestamps from a template timeline (FT-2747)`.

### Task 6: Create body → import body, client method

**Files:**
- Create: `src/api-client/payload/import-body.ts`, `src/api-client/payload/import-body.test.ts`
- Modify: `src/api-client/api-client.ts` (+ test)

**Interfaces:**
- Consumes: `ImportTimestamps` (Task 5).
- Produces:
  ```ts
  export interface ImportOptions { iteration: number; timestamps: ImportTimestamps; source?: string; seed?: string;
    trafficSeed?: string; datasourceId?: number; state?: string; }
  export interface PendingScreenshot { variant: number; label?: string; file: ScreenshotData }
  export function toImportBody(createBody: Record<string, unknown>, opts: ImportOptions):
    { body: Record<string, unknown>; pendingScreenshots: PendingScreenshot[] };
  // api-client.ts
  importExperiment(body: Record<string, unknown>): Promise<{ experiment: Experiment; experiment_note?: unknown }>; // POST /experiments/import
  ```

Rules: `type: holdout` → throw `"Holdouts cannot be imported; create them with abs experiments create"`; strip the create-only fields listed in Global Constraints; `variant_screenshots` entries with `file_upload` move to `pendingScreenshots` (the rest keep `screenshot_file_upload_id`); validate `iteration` (int 1..32767), `source` (<= 128), `seed`/`trafficSeed` (`^-?\d{1,19}$`), `datasourceId` (int >= 1), `state` (`created|ready|development|running|stopped`) and only then set them; `timestamps` set last. Default `source`: none (sent only when given).

- [ ] **Step 1: Failing tests:** strips every create-only field (assert each key absent); keeps `nr_variants`, `percentages`, `type`, `custom_section_field_values`; moves inline screenshots to `pendingScreenshots`; rejects holdouts; rejects `seed: '12a'` and a 129-char source; `api-client.test.ts`: `importExperiment` POSTs `/experiments/import` and returns `experiment`/`experiment_note`, and surfaces a 422 `errors` array.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(experiments): transform create bodies into import bodies (FT-2747)`.

### Task 7: `abs experiments import` command

**Files:**
- Create: `src/core/experiments/import.ts` (+ test), `src/commands/experiments/import.ts` (+ test)
- Modify: `src/commands/experiments/index.ts`, `src/core/experiments/index.ts`, `src/api-client/index.ts` (exports)

**Interfaces:**
- Consumes: Tasks 4-6, `buildPayloadFromTemplate`, `client.uploadFile`, `client.getCurrentUser`, `client.listUsers`.
- Produces:
  ```ts
  export interface ImportExperimentParams { template: ExperimentTemplate; defaultType: string; iteration?: number;
    source?: string; seed?: string; trafficSeed?: string; datasource?: string; state?: string;
    timestampsOverride?: ImportTimestamps; dryRun?: boolean; now?: Date; }
  export async function buildImportRequest(client: APIClient, params: ImportExperimentParams):
    Promise<{ body: Record<string, unknown>; pendingScreenshots: PendingScreenshot[]; warnings: string[] }>;
  export async function importExperiment(client: APIClient, params: ImportExperimentParams):
    Promise<CommandResult<{ id: number; name: string; iteration: number; state?: string; raw: unknown }>>;
  ```

Command: `abs experiments import --from-file <path|->` (required) `[--iteration <n>]` (default: template `iteration`, else 1) `[--source <label>]` (default template `source`) `[--seed <n>] [--traffic-seed <n>]` `[--datasource <name|id>]` (resolved via `listDatasources`) `[--state <state>]` `[--timestamps <json|@file>]` (replaces the template timeline) `[--name <name>]` (override). Template frontmatter may also carry `iteration`, `source`, `seed`, `traffic_seed`, `datasource` (known keys; create warns they are import-only). Users: resolve `user:` refs (id, email, "First Last", "Name <email>") with `resolveBySearch` over `listUsers({search})` and the existing owner matching; ambiguous/unknown → throw naming the ref. `getCurrentUser()` called only when an entry lacks a user. Screenshots: when not dry-run, upload each pending screenshot with `uploadFile('variant_screenshots', file)` and add `{variant, screenshot_file_upload_id, label?}`; when `globalOptions.dryRun`, skip uploads and print `dry-run: N variant screenshot(s) would be uploaded before the import` to stderr. A template with no timeline and no `--timestamps` → throw `"experiments import needs a ## Timeline section or --timestamps"`. Output: table → `✓ Experiment imported with ID: <id>` + name/iteration/state lines; other formats via `printResult` with `raw`. Warnings printed yellow like create.

- [ ] **Step 1: Failing tests:** core: builds the expected import body from a template string (exact object, mocked client); resolves `user:` by email and defaults to whoami; skips uploads and omits inline screenshots when `dryRun`; uploads and references them otherwise; `--timestamps` override replaces the timeline; missing timeline throws. Command: `--dry-run` path — mock client whose `importExperiment` rejects with `DryRunError` → exits 0 and prints the dry-run message (same pattern as `create.test.ts`); prints the success line; registered under `experiments`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit + **push** (first coherent checkpoint) `feat(experiments): add experiments import command (FT-2747)`.

### Task 8: Serializer and generate-template round-trip

**Files:** Modify `src/api-client/template/serializer.ts`, `src/api-client/template/generator.ts` (+ their tests, `roundtrip.test.ts`)

Serializer emits (frontmatter, only when set on the experiment): `minimum_detectable_effect`, the `group_sequential_*` fields (GST only), `secondary_metric_analysis_type`, `fully_sequential_max_duration_interval`; for switchbacks `randomization_type: switchback`, `switchback_cluster` (cluster name when the response carries it, else id), `switchback_cluster_values` (list), `switchback_period`/`switchback_duration`/`switchback_burn_in`/`switchback_burn_out`/`switchback_carryover`/`switchback_estimand` from the `*_interval`/plain API fields, and no `unit_type`; for holdouts `holdout_type`, `holdout_duration_months` (or `none`), `holdout_restart_automatically`, `holdout_inclusion`; `holdout_participation` as `id:mode` items. Generator adds single-line `<!-- key: value -->` hints for FST, switchback and holdout keys, plus a commented note pointing at `## Timeline` for imports (comments must start with `<!--` so the section key/value scan ignores them).

- [ ] **Step 1: Failing tests:** `roundtrip.test.ts`: serialize → parse → build for (a) an FST experiment, (b) a switchback experiment (mocked cluster list), (c) a holdout — built payload equals the source's relevant fields; generator test: output contains the hints and still parses with no unknown-field warnings.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(experiments): round-trip switchback, holdout and FST fields in templates (FT-2747)`.

### Task 9: `abs switchback-clusters` command group

**Files:** Create `src/core/switchback-clusters/{index.ts,switchback-clusters.ts,switchback-clusters.test.ts}`, `src/commands/switchback-clusters/{index.ts,switchback-clusters.test.ts}`; modify `src/program.ts`.

**Interfaces:**
- Consumes: Task 2 client methods, `client.getUnitType`, `client.updateUnitType`, `client.getGoal`, `client.updateGoal`, `resolveByName`.
- Produces: `linkSwitchbackCluster(client, { cluster: string; unitType?: string; attributePath?: string; goal?: string; propertyPath?: string }): Promise<CommandResult<...>>`.

Commands: `list` (via `createListCommand`), `get <name|id>`, `create --name --description` (description default `""`), `archive <name|id> [--unarchive]`, `link <cluster> (--unit-type <name|id> --attribute-path <path>) | (--goal <name|id> --property-path <path>)`. `link` is read-modify-write: reads the unit type's/goal's current `switchback_clusters`, replaces or adds the entry for this cluster, PUTs the full list (the PUT replaces the array). Alias `sb-clusters`.

- [ ] **Step 1: Failing tests:** link preserves another cluster's existing link and updates this cluster's path; link requires the path matching the target; create/archive call the right client methods.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(switchback-clusters): list, get, create, archive and link clusters (FT-2747)`.

### Task 10: README, full verification, version bump

**Files:** `README.md`, `package.json`

- [ ] **Step 1:** README: add `abs experiments import` examples to the Experiments block, a `#### Import historical experiments` subsection (flags, Timeline format with an example, user resolution, dry-run behaviour, 409/422), new template fields table rows for FST/switchback/holdout, the `switchback-clusters` commands, and the beta flags (`switchbacks` dev flag, `beta_feature_asympcs_enabled`, `beta_feature_holdouts_enabled`). Do not run Prettier on it.
- [ ] **Step 2:** `npm run typecheck && npm run lint && npm test && npm run format` → all pass; `git diff --stat` shows no unintended reformatting.
- [ ] **Step 3:** `npm version minor --no-git-tag-version` (1.18.0 → 1.19.0); commit `chore(release): bump cli to 1.19.0`; push.

---

## Open questions (defaults the plan takes unless told otherwise)

1. Timeline without `create`: synthesize `create` one hour before the earliest entry (as `importing.py` does) with a warning, or reject? Plan: synthesize.
2. `stop` without `reason:`: default `operational_decision` (as create_experiment) with a warning? Plan: yes.
3. Template `state:` on import: ignored (state is derived from the timeline); `--state` passes an explicit value (needed for a stopped feature). Plan: yes.
4. Holdout default variant names `held_out` / `full_on_only` / `normal` (the web form uses `0`/`1`/`2`). Plan: descriptive names.
5. `switchback_duration` has no client default and is required locally (the server's `isValidSwitchbackDuration` rejects a missing one). create_experiment's `(duration_days + 14) * 24h` default stays in the Python tool.
6. `docs/` is git-ignored in this repo; the plan is committed with `git add -f`. Say if it should live elsewhere or not be committed.
