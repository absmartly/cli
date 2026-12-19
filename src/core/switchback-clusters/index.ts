import type { APIClient } from '../../api-client/api-client.js';
import { resolveByName } from '../../api-client/payload/resolver.js';
import { GoalId, UnitTypeId } from '../../lib/api/branded-types.js';

export async function resolveSwitchbackCluster(client: APIClient, ref: string, archived = false) {
  if (/^[1-9]\d*$/.test(ref) && Number.isSafeInteger(Number(ref))) {
    return client.getSwitchbackCluster(Number(ref));
  }
  return resolveByName(
    await client.listSwitchbackClusters({ search: ref, archived }),
    ref,
    'Switchback cluster'
  );
}

function replaceLink<T extends { switchback_cluster_id: number }>(current: T[], link: T): T[] {
  return [
    ...current.filter((row) => row.switchback_cluster_id !== link.switchback_cluster_id),
    link,
  ];
}

export async function linkSwitchbackCluster(
  client: APIClient,
  params: {
    cluster: string;
    unitType?: string | undefined;
    attributePath?: string | undefined;
    goal?: string | undefined;
    propertyPath?: string | undefined;
  }
) {
  const { unitType, goal, attributePath, propertyPath } = params;
  if (unitType && !goal && attributePath?.trim() && propertyPath === undefined) {
    const cluster = await resolveSwitchbackCluster(client, params.cluster);
    const id = /^[1-9]\d*$/.test(unitType)
      ? UnitTypeId(Number(unitType))
      : resolveByName(await client.listUnitTypes({ search: unitType }), unitType, 'Unit type').id;
    const current = await client.getUnitType(id);
    const links =
      (
        current as {
          switchback_clusters?: Array<{ switchback_cluster_id: number; attribute_path: string }>;
        }
      ).switchback_clusters ?? [];
    return client.updateUnitType(id, {
      switchback_clusters: replaceLink(links, {
        switchback_cluster_id: cluster.id,
        attribute_path: attributePath,
      }),
    });
  }
  if (goal && !unitType && propertyPath?.trim() && attributePath === undefined) {
    const cluster = await resolveSwitchbackCluster(client, params.cluster);
    const id = /^[1-9]\d*$/.test(goal)
      ? GoalId(Number(goal))
      : resolveByName(await client.listGoals({ search: goal }), goal, 'Goal').id;
    const current = await client.getGoal(id);
    const links =
      (
        current as {
          switchback_clusters?: Array<{ switchback_cluster_id: number; property_path: string }>;
        }
      ).switchback_clusters ?? [];
    return client.updateGoal(id, {
      switchback_clusters: replaceLink(links, {
        switchback_cluster_id: cluster.id,
        property_path: propertyPath,
      }),
    });
  }
  throw new Error('Use either --unit-type with --attribute-path, or --goal with --property-path');
}
