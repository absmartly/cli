import { Command } from 'commander';
import chalk from 'chalk';
import {
  getAPIClientFromOptions,
  getGlobalOptions,
  printResult,
  withErrorHandling,
} from '../../lib/utils/api-helper.js';
import { experimentToMarkdown } from '../../api-client/template/serializer.js';
import { parseExperimentMarkdown } from '../../api-client/template/parser.js';
import { buildPayloadFromTemplate } from '../../api-client/template/build-from-template.js';
import { readTemplateFile } from '../../lib/template/parser.js';
import { runInteractiveEditor } from '../../lib/interactive/run.js';
import { withAnalysisReset } from '../../api-client/payload/analysis.js';
import type { ExperimentInput } from '../../api-client/index.js';
import { parseExperimentIdOrName } from './resolve-id.js';
import { getDefaultType } from './default-type.js';
import { registerCustomFieldOptions, extractCustomFieldValues } from './custom-field-options.js';
import {
  validateRestartParams,
  buildRestartChanges,
  restartExperiment,
  restartTargetType,
  VALID_RESTART_REASONS,
  VALID_RESTART_TYPES,
} from '../../core/experiments/restart.js';

export const restartCommand = new Command('restart')
  .description('Restart a stopped experiment')
  .argument('<id>', 'experiment ID or name', parseExperimentIdOrName)
  .option('--from-file <path>', 'apply template changes before restarting')
  .option('--note <text>', 'note about the restart', 'Restarted via CLI')
  .option('--reason <reason>', `reason for restart (${VALID_RESTART_REASONS.join(', ')})`)
  .option('--reshuffle', 'reshuffle variant assignments')
  .option('--state <state>', 'target state: running or development', 'running')
  .option('--as-type <type>', `convert type on restart (${VALID_RESTART_TYPES.join(', ')})`);

registerCustomFieldOptions(restartCommand, getDefaultType());

restartCommand.option('-i, --interactive', 'interactive step-by-step editor');

restartCommand.action(
  withErrorHandling(async (nameOrId: string, options) => {
    const globalOptions = getGlobalOptions(restartCommand);
    const client = await getAPIClientFromOptions(globalOptions);
    const id = await client.resolveExperimentId(nameOrId);

    const params = {
      experimentId: id,
      note: options.note,
      reason: options.reason,
      reshuffle: options.reshuffle,
      state: options.state,
      asType: options.asType,
      templateContent: options.fromFile ? readTemplateFile(options.fromFile) : undefined,
      defaultType: getDefaultType(),
      customFieldValues: extractCustomFieldValues(
        options,
        getDefaultType(),
        globalOptions.profile as string
      ),
    };

    validateRestartParams(params);

    let changes: Partial<ExperimentInput> | undefined;

    if (options.interactive) {
      const targetType = restartTargetType(options.asType, getDefaultType());
      const experiment = await client.getExperiment(id);
      const md = await experimentToMarkdown(experiment);
      // The export carries the source's type, which --as-type replaces.
      const template = parseExperimentMarkdown(md, {
        type: options.asType ? targetType : undefined,
        defaultType: targetType,
      });
      const edited = await runInteractiveEditor(client, template, targetType);
      if (!edited) return;
      const result = await buildPayloadFromTemplate(client, edited, targetType);
      for (const warning of result.warnings) {
        console.log(chalk.yellow(`Warning: ${warning}`));
      }
      changes = withAnalysisReset(result.payload) as Partial<ExperimentInput>;
    } else {
      const built = await buildRestartChanges(client, params);
      for (const warning of built.warnings) {
        console.log(chalk.yellow(`⚠ ${warning}`));
      }
      changes = built.changes;
    }

    const result = await restartExperiment(client, params, changes);
    const typeNote = options.asType ? ` as ${options.asType}` : '';
    printResult(globalOptions, {
      message: `Experiment ${id} restarted${typeNote} → new iteration ID: ${result.data.newId}`,
      id: result.data.newId,
      raw: result.data,
    });
  })
);
