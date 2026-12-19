import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFileSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { importCommand } from './import.js';
import { experimentsCommand } from './index.js';
import { getAPIClientFromOptions, getGlobalOptions } from '../../lib/utils/api-helper.js';
import { DryRunError } from '../../api-client/http-client.js';
import { resetCommand } from '../../test/helpers/command-reset.js';

vi.mock('../../lib/utils/api-helper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/utils/api-helper.js')>();
  return { ...actual, getAPIClientFromOptions: vi.fn(), getGlobalOptions: vi.fn() };
});

const PIXEL = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const TEMPLATE = `---
name: history
analysis_type: fixed_horizon
---

## Variants

### variant_0

name: control

### variant_1

name: treatment
![shot](data:image/gif;base64,${PIXEL})

## Timeline

### create
time: 2020-01-01T09:00:00Z
user: 3

### start
time: 2020-01-03T09:00:00Z
user: 3
`;

describe('experiments import command', () => {
  const tmpFile = join(process.cwd(), 'test-import-template.md');
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let processExitSpy: ReturnType<typeof vi.spyOn>;

  const mockClient = {
    listApplications: vi.fn().mockResolvedValue([]),
    listUnitTypes: vi.fn().mockResolvedValue([]),
    listCustomSectionFields: vi.fn().mockResolvedValue([]),
    listUsers: vi.fn().mockResolvedValue([]),
    getCurrentUser: vi.fn().mockResolvedValue({ id: 1 }),
    uploadFile: vi.fn().mockResolvedValue({ id: 44 }),
    importExperiment: vi.fn().mockResolvedValue({
      ok: true,
      experiment: { id: 9, name: 'history', iteration: 1, state: 'running' },
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetCommand(importCommand);
    writeFileSync(tmpFile, TEMPLATE);
    vi.mocked(getAPIClientFromOptions).mockResolvedValue(mockClient as never);
    vi.mocked(getGlobalOptions).mockReturnValue({ output: 'table' } as never);
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation((code?) => {
      throw new Error(`process.exit: ${code}`);
    });
  });

  afterEach(() => {
    if (existsSync(tmpFile)) unlinkSync(tmpFile);
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  it('is registered under experiments', () => {
    expect(experimentsCommand.commands.map((c) => c.name())).toContain('import');
  });

  it('uploads screenshots, imports, and prints the new ID', async () => {
    await importCommand.parseAsync([
      'node',
      'test',
      '--from-file',
      tmpFile,
      '--source',
      'legacy-tool',
    ]);
    expect(mockClient.uploadFile).toHaveBeenCalledWith(
      'variant_screenshots',
      expect.objectContaining({ file_name: 'treatment.gif' })
    );
    const body = mockClient.importExperiment.mock.calls[0]![0];
    expect(body).toMatchObject({
      name: 'history',
      iteration: 1,
      source: 'legacy-tool',
      variant_screenshots: [{ variant: 1, label: 'shot', screenshot_file_upload_id: 44 }],
      timestamps: {
        create: { user_id: 3, at: '2020-01-01T09:00:00.000Z' },
        start: { user_id: 3, at: '2020-01-03T09:00:00.000Z' },
      },
    });
    expect(consoleSpy.mock.calls.flat().join(' ')).toContain('Experiment imported with ID: 9');
  });

  it('imports a type-less file as a feature under the features alias', async () => {
    const argv = process.argv;
    process.argv = ['node', 'abs', 'features', 'import'];
    try {
      await importCommand.parseAsync(['--from-file', tmpFile], { from: 'user' });
      expect(mockClient.importExperiment).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'feature' })
      );
      expect(mockClient.importExperiment.mock.calls[0]![0]).not.toHaveProperty('analysis_type');
    } finally {
      process.argv = argv;
    }
  });

  it('under --dry-run skips the upload, reports it, and exits cleanly', async () => {
    vi.mocked(getGlobalOptions).mockReturnValue({ output: 'table', dryRun: true } as never);
    mockClient.importExperiment.mockRejectedValueOnce(
      new DryRunError('POST', '/experiments/import')
    );
    await importCommand.parseAsync(['node', 'test', '--from-file', tmpFile]);
    expect(mockClient.uploadFile).not.toHaveBeenCalled();
    expect(mockClient.importExperiment.mock.calls[0]![0].variant_screenshots).toEqual([]);
    const stderr = consoleErrorSpy.mock.calls.flat().join(' ');
    expect(stderr).toContain('1 variant screenshot(s) would be uploaded');
    expect(stderr).toContain('Dry run');
    expect(processExitSpy).not.toHaveBeenCalled();
  });

  it('replaces the timeline with --timestamps', async () => {
    const timestamps = { create: { user_id: 5, at: '2020-01-01T00:00:00Z' } };
    await importCommand.parseAsync([
      'node',
      'test',
      '--from-file',
      tmpFile,
      '--timestamps',
      JSON.stringify(timestamps),
    ]);
    expect(mockClient.importExperiment.mock.calls[0]![0].timestamps).toEqual(timestamps);
  });

  it('fails when --iteration is not an integer', async () => {
    await expect(
      importCommand.parseAsync(['node', 'test', '--from-file', tmpFile, '--iteration', '2x'])
    ).rejects.toThrow('process.exit: 1');
    expect(consoleErrorSpy.mock.calls.flat().join(' ')).toContain(
      'iteration must be an integer from 1 to 32767'
    );
    expect(mockClient.importExperiment).not.toHaveBeenCalled();
  });
});
