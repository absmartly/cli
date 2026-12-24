import { Command } from 'commander';
import {
  getAPIClientFromOptions,
  getGlobalOptions,
  printFormatted,
  printResult,
  withErrorHandling,
} from '../../lib/utils/api-helper.js';
import { createListCommand } from '../../lib/utils/list-command.js';
import {
  linkSwitchbackCluster,
  resolveSwitchbackCluster,
} from '../../core/switchback-clusters/index.js';

export const switchbackClustersCommand = new Command('switchback-clusters')
  .alias('sb-clusters')
  .description('Manage switchback clusters');

const list = createListCommand({
  description: 'List switchback clusters',
  fetch: (client, options) => client.listSwitchbackClusters(options),
});
const get = new Command('get')
  .description('Get a switchback cluster')
  .argument('<cluster>', 'cluster name or ID');
get.action(
  withErrorHandling(async (ref: string) => {
    const options = getGlobalOptions(get);
    const client = await getAPIClientFromOptions(options);
    printFormatted(await resolveSwitchbackCluster(client, ref, true), options);
  })
);

const create = new Command('create')
  .description('Create a switchback cluster')
  .requiredOption('--name <name>', 'cluster name')
  .option('--description <text>', 'cluster description', '');
create.action(
  withErrorHandling(async ({ name, description }) => {
    const options = getGlobalOptions(create);
    const client = await getAPIClientFromOptions(options);
    const cluster = await client.createSwitchbackCluster({ name, description });
    printResult(options, {
      message: `✓ Created switchback cluster ${cluster.id}`,
      id: cluster.id,
      raw: cluster,
    });
  })
);

const archive = new Command('archive')
  .description('Archive or unarchive a switchback cluster')
  .argument('<cluster>', 'cluster name or ID')
  .option('--unarchive', 'unarchive instead');
archive.action(
  withErrorHandling(async (ref: string, { unarchive }) => {
    const options = getGlobalOptions(archive);
    const client = await getAPIClientFromOptions(options);
    const cluster = await resolveSwitchbackCluster(client, ref, true);
    await client.archiveSwitchbackCluster(cluster.id, unarchive);
    printResult(options, {
      message: `✓ ${unarchive ? 'Unarchived' : 'Archived'} switchback cluster ${cluster.id}`,
      id: cluster.id,
    });
  })
);

const link = new Command('link')
  .description(
    'Link a cluster to a unit type attribute or a goal property (keeps links to other clusters)'
  )
  .argument('<cluster>', 'cluster name or ID')
  .option('--unit-type <ref>', 'unit type name or ID')
  .option('--attribute-path <path>', 'unit attribute path')
  .option('--goal <ref>', 'goal name or ID')
  .option('--property-path <path>', 'goal property path');
link.action(
  withErrorHandling(async (ref: string, input) => {
    const options = getGlobalOptions(link);
    const client = await getAPIClientFromOptions(options);
    const target = await linkSwitchbackCluster(client, { ...input, cluster: ref });
    printResult(options, {
      message: `✓ Linked switchback cluster to ${target.name}`,
      id: target.id,
      raw: target,
    });
  })
);

for (const command of [list, get, create, archive, link])
  switchbackClustersCommand.addCommand(command);
