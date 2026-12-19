import { describe, it, expect, vi } from 'vitest';
import type { APIClient } from '../../api-client/api-client.js';
import { linkSwitchbackCluster } from './index.js';

describe('linkSwitchbackCluster', () => {
  it('preserves links to other clusters when setting a unit attribute', async () => {
    const mock = {
      getSwitchbackCluster: vi.fn().mockResolvedValue({ id: 7 }),
      getUnitType: vi.fn().mockResolvedValue({
        switchback_clusters: [
          { switchback_cluster_id: 8, attribute_path: 'region' },
          { switchback_cluster_id: 7, attribute_path: 'old' },
        ],
      }),
      updateUnitType: vi.fn(),
    };
    await linkSwitchbackCluster(mock as unknown as APIClient, {
      cluster: '7',
      unitType: '4',
      attributePath: 'store',
    });
    expect(mock.updateUnitType).toHaveBeenCalledWith(4, {
      switchback_clusters: [
        { switchback_cluster_id: 8, attribute_path: 'region' },
        { switchback_cluster_id: 7, attribute_path: 'store' },
      ],
    });
  });

  it('requires the appropriate path and exactly one target', async () => {
    await expect(
      linkSwitchbackCluster({} as APIClient, { cluster: '7', goal: '4', attributePath: 'store' })
    ).rejects.toThrow(/--property-path/);
  });
});
