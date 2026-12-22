import { Command } from 'commander';
import chalk from 'chalk';
import {
  getAPIClientFromOptions,
  getGlobalOptions,
  printResult,
  withErrorHandling,
} from '../../lib/utils/api-helper.js';
import { parseExperimentFile } from '../../lib/template/parser.js';
import { parseTimestampsOverride } from '../../api-client/payload/import-timestamps.js';
import { buildImportRequest, importExperiment } from '../../core/experiments/import.js';
import { getDefaultType } from './default-type.js';

export const importCommand = new Command('import')
  .description('Import an experiment and its historical lifecycle')
  .requiredOption('--from-file <path>', 'Markdown template file (use - for stdin)')
  .option('--name <name>', 'override the experiment name')
  .option('--iteration <n>', 'iteration to import (default: 1)')
  .option('--source <label>', 'historical provenance label')
  .option('--seed <n>', 'historical assignment seed as a decimal string')
  .option('--traffic-seed <n>', 'historical traffic seed as a decimal string')
  .option('--datasource <name|id>', 'historical datasource')
  .option('--state <state>', 'explicit final state (otherwise derived from timestamps)')
  .option('--timestamps <json|@file>', 'raw timestamps object, replacing the Timeline section')
  .action(
    withErrorHandling(async (options) => {
      const globalOptions = getGlobalOptions(importCommand);
      const timestampsOverride =
        options.timestamps === undefined ? undefined : parseTimestampsOverride(options.timestamps);
      const parseWarnings: string[] = [];
      const template = parseExperimentFile(options.fromFile, {
        forImport: true,
        ignoreTimeline: timestampsOverride !== undefined,
        warnings: parseWarnings,
        defaultType: getDefaultType(),
      });
      if (options.name !== undefined) template.name = options.name;
      const client = await getAPIClientFromOptions(globalOptions);
      const request = await buildImportRequest(client, {
        ...options,
        template,
        defaultType: getDefaultType(),
        timestampsOverride,
      });
      for (const warning of [...parseWarnings, ...request.warnings])
        console.error(chalk.yellow(`Warning: ${warning}`));
      if (globalOptions.dryRun && request.pendingScreenshots.length) {
        console.error(
          `Dry run: ${request.pendingScreenshots.length} variant screenshot(s) would be uploaded before the import`
        );
      }
      // The dry-run client prints this request and blocks it.
      if (globalOptions.dryRun) await client.importExperiment(request.body);
      const { data } = await importExperiment(client, request, globalOptions.dryRun);
      printResult(globalOptions, {
        id: data.id,
        raw: data.raw,
        message: `✓ Experiment imported with ID: ${data.id} (${data.name}, iteration ${data.iteration}${data.state ? `, ${data.state}` : ''})`,
      });
    })
  );
