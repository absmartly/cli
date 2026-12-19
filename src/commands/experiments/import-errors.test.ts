import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFileSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { http, HttpResponse } from 'msw';
import { server } from '../../test/mocks/server.js';
import { createAPIClient } from '../../lib/api/client.js';
import { isLiveMode, TEST_BASE_URL, TEST_API_KEY } from '../../test/helpers/test-config.js';
import { importCommand } from './import.js';
import { getAPIClientFromOptions, getGlobalOptions } from '../../lib/utils/api-helper.js';
import { resetCommand } from '../../test/helpers/command-reset.js';

vi.mock('../../lib/utils/api-helper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/utils/api-helper.js')>();
  return { ...actual, getAPIClientFromOptions: vi.fn(), getGlobalOptions: vi.fn() };
});

const TEMPLATE = `---
name: history
analysis_type: fixed_horizon
---

## Timeline

### create
time: 2020-01-01T09:00:00Z
user: 3
`;

// Runs the real client and HTTP adapter against mocked API responses, so the
// printed errors are what a user sees for the import endpoint's failures.
describe.skipIf(isLiveMode)('experiments import API errors', () => {
  const tmpFile = join(process.cwd(), 'test-import-errors-template.md');
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let processExitSpy: ReturnType<typeof vi.spyOn>;

  function respondToImport(status: number, body: unknown) {
    server.use(
      http.get(`${TEST_BASE_URL}/applications`, () => HttpResponse.json({ applications: [] })),
      http.get(`${TEST_BASE_URL}/unit_types`, () => HttpResponse.json({ unit_types: [] })),
      http.get(`${TEST_BASE_URL}/experiment_custom_section_fields`, () =>
        HttpResponse.json({ experiment_custom_section_fields: [] })
      ),
      http.post(`${TEST_BASE_URL}/experiments/import`, () => HttpResponse.json(body, { status }))
    );
  }

  async function runImport(): Promise<string> {
    await expect(
      importCommand.parseAsync(['node', 'test', '--from-file', tmpFile])
    ).rejects.toThrow('process.exit: 1');
    return consoleErrorSpy.mock.calls.flat().join('\n');
  }

  beforeEach(() => {
    resetCommand(importCommand);
    writeFileSync(tmpFile, TEMPLATE);
    vi.mocked(getAPIClientFromOptions).mockResolvedValue(
      createAPIClient(TEST_BASE_URL, TEST_API_KEY) as never
    );
    vi.mocked(getGlobalOptions).mockReturnValue({ output: 'table' } as never);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation((code?) => {
      throw new Error(`process.exit: ${code}`);
    });
  });

  afterEach(() => {
    server.resetHandlers();
    if (existsSync(tmpFile)) unlinkSync(tmpFile);
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  it('prints every validation error from a 422 and exits non-zero', async () => {
    respondToImport(422, {
      ok: false,
      errors: [
        'timestamps.start.at: must not precede create',
        'Minimum detectable effect or max runtime is required',
      ],
    });
    const output = await runImport();
    expect(output).toContain('timestamps.start.at: must not precede create');
    expect(output).toContain('Minimum detectable effect or max runtime is required');
    expect(output).toContain('POST /experiments/import');
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it('prints the conflict from a 409 and exits non-zero', async () => {
    respondToImport(409, {
      ok: false,
      errors: ['An experiment with this name and iteration already exists.'],
    });
    const output = await runImport();
    expect(output).toContain('An experiment with this name and iteration already exists.');
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it('treats an ok:false body with a 200 status as a failure', async () => {
    respondToImport(200, { ok: false, errors: ['Experiment import is disabled'] });
    const output = await runImport();
    expect(output).toContain('importExperiment failed: Experiment import is disabled');
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });
});
