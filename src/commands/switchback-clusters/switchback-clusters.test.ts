import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { switchbackClustersCommand } from './index.js';
import { getAPIClientFromOptions, getGlobalOptions } from '../../lib/utils/api-helper.js';
import { resetCommand } from '../../test/helpers/command-reset.js';

vi.mock('../../lib/utils/api-helper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/utils/api-helper.js')>();
  return { ...actual, getAPIClientFromOptions: vi.fn(), getGlobalOptions: vi.fn() };
});

describe('switchback-clusters command', () => {
  const mockClient = {
    listSwitchbackClusters: vi.fn().mockResolvedValue([{ id: 7, name: 'Store' }]),
    getSwitchbackCluster: vi.fn().mockResolvedValue({ id: 7, name: 'Store' }),
    createSwitchbackCluster: vi.fn().mockResolvedValue({ id: 8, name: 'Country' }),
    archiveSwitchbackCluster: vi.fn().mockResolvedValue(undefined),
  };
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCommand(switchbackClustersCommand);
    vi.mocked(getAPIClientFromOptions).mockResolvedValue(mockClient as never);
    vi.mocked(getGlobalOptions).mockReturnValue({ output: 'table' } as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => logSpy.mockRestore());

  it('has every subcommand with a description', () => {
    const subs = switchbackClustersCommand.commands;
    expect(subs.map((c) => c.name())).toEqual(['list', 'get', 'create', 'archive', 'link']);
    for (const sub of subs) expect(sub.description()).not.toBe('');
  });

  it('creates a cluster with an empty default description', async () => {
    await switchbackClustersCommand.parseAsync(['create', '--name', 'Country'], { from: 'user' });
    expect(mockClient.createSwitchbackCluster).toHaveBeenCalledWith({
      name: 'Country',
      description: '',
    });
  });

  it('archives a cluster resolved by name', async () => {
    await switchbackClustersCommand.parseAsync(['archive', 'Store'], { from: 'user' });
    expect(mockClient.listSwitchbackClusters).toHaveBeenCalledWith({
      search: 'Store',
      archived: true,
    });
    expect(mockClient.archiveSwitchbackCluster).toHaveBeenCalledWith(7, undefined);
  });
});
