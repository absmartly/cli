import { importCommand } from './import.js';
import { Command } from 'commander';
import { addFieldProjectionHelp } from '../../lib/utils/api-helper.js';
import { listCommand } from './list.js';
import { getCommand } from './get.js';
import { analyzeCommand } from './analyze.js';
import { searchCommand } from './search.js';
import { startCommand } from './start.js';
import { stopCommand } from './stop.js';
import { archiveCommand } from './archive.js';
import { activityCommand } from './activity.js';
import { generateTemplateCommand } from './generate-template.js';
import { createCommand } from './create.js';
import { updateCommand } from './update.js';
import { developmentCommand } from './development.js';
import { restartCommand } from './restart.js';
import { fullOnCommand } from './full-on.js';
import { scheduleCommand } from './schedule.js';
import { metricsCommand } from './metrics.js';
import { parentCommand } from './parent.js';
import { accessCommand } from './access.js';
import { followCommand, unfollowCommand } from './follow.js';
import { annotationsCommand } from './annotations.js';
import { alertsCommand } from './alerts.js';
import { recommendationsCommand } from './recommendations.js';
import { exportCommand } from './export.js';
import { requestUpdateCommand } from './request-update.js';
import { cloneCommand } from './clone.js';
import { refreshFieldsCommand } from './refresh-fields.js';
import { diffCommand } from './diff.js';
import { watchCommand } from './watch.js';
import { bulkCommand } from './bulk.js';
import { customFieldsCommand } from './custom-fields.js';
import { estimateParticipantsCommand } from './estimate-participants.js';

const subcommands = [
  listCommand,
  getCommand,
  analyzeCommand,
  searchCommand,
  createCommand,
  importCommand,
  cloneCommand,
  updateCommand,
  startCommand,
  stopCommand,
  archiveCommand,
  activityCommand,
  generateTemplateCommand,
  developmentCommand,
  restartCommand,
  fullOnCommand,
  scheduleCommand,
  metricsCommand,
  parentCommand,
  accessCommand,
  followCommand,
  unfollowCommand,
  annotationsCommand,
  alertsCommand,
  recommendationsCommand,
  exportCommand,
  requestUpdateCommand,
  refreshFieldsCommand,
  diffCommand,
  watchCommand,
  bulkCommand,
  customFieldsCommand,
  estimateParticipantsCommand,
];

export const experimentsCommand = new Command('experiments')
  .alias('exp')
  .alias('experiment')
  .alias('features')
  .alias('feature')
  .description('Experiment and feature flag commands');

// These read commands honor the global --show/--exclude/--show-only flags;
// surface that on their --help (the flags live on the root program).
for (const cmd of [listCommand, getCommand, customFieldsCommand]) addFieldProjectionHelp(cmd);

for (const cmd of subcommands) experimentsCommand.addCommand(cmd);
