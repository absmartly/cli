import type { APIClient } from '../../api-client/api-client.js';
import type { CommandResult } from '../types.js';
import type { Experiment } from '../../lib/api/types.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';
import {
  parseExperimentMarkdown,
  type ExperimentTemplate,
} from '../../api-client/template/parser.js';
import { buildPayloadFromStored, templateOfStored } from './from-stored.js';
import { mergeTemplateOverrides } from '../../api-client/template/merge-overrides.js';

export interface CloneExperimentParams {
  experimentId: ExperimentId;
  name?: string;
  displayName?: string;
  state?: string;
  overrideContent?: string | undefined;
  defaultType: string;
  apiEndpoint: string;
  apiKey?: string | undefined;
}

export interface CloneExperimentResult {
  sourceId: ExperimentId;
  id: number;
  name: string;
  type: string | undefined;
}

export interface CloneTemplate {
  experiment: Experiment;
  /** The template of the source. */
  base: ExperimentTemplate;
  /** The template of the clone. */
  template: ExperimentTemplate;
}

export async function loadCloneTemplate(
  client: APIClient,
  params: CloneExperimentParams
): Promise<CloneTemplate> {
  const experiment = await client.getExperiment(params.experimentId);
  const hasScreenshots =
    ((experiment.variant_screenshots as unknown[] | undefined)?.length ?? 0) > 0;
  const base = await templateOfStored(
    experiment,
    { defaultType: params.defaultType },
    {
      apiEndpoint: params.apiEndpoint,
      ...(hasScreenshots && params.apiKey
        ? {
            apiKey: params.apiKey,
            screenshotsDir: '.screenshots',
          }
        : {}),
    }
  );

  let template = { ...base };
  if (params.overrideContent) {
    const overrideTemplate = parseExperimentMarkdown(params.overrideContent, {
      defaultType: template.type ?? params.defaultType,
      omitDefaults: true,
    });
    template = mergeTemplateOverrides(template, overrideTemplate);
  }

  if (params.name) template.name = params.name;
  if (params.displayName) template.display_name = params.displayName;
  template.state = params.state ?? 'created';
  return { experiment, base, template };
}

export async function buildClonePayload(
  client: APIClient,
  params: CloneExperimentParams,
  source?: CloneTemplate
): Promise<{ payload: Partial<Experiment>; warnings: string[] }> {
  const { experiment, base, template } = source ?? (await loadCloneTemplate(client, params));
  const { payload, warnings } = await buildPayloadFromStored(
    client,
    experiment,
    base,
    template,
    params.defaultType
  );
  return { payload: payload as Partial<Experiment>, warnings };
}

export async function cloneExperiment(
  client: APIClient,
  payload: Record<string, unknown>,
  sourceId: ExperimentId
): Promise<CommandResult<CloneExperimentResult>> {
  const created = await client.createExperiment(payload);
  return {
    data: {
      sourceId,
      id: created.id,
      name: created.name,
      type: created.type,
    },
  };
}
